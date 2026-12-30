/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {
  HeapNodeIdSet,
  IHeapNode,
  IHeapSnapshot,
  LeakTrace,
  LeakTracePathItem,
  TraceDiff,
  Optional,
  TraceCluster,
  TraceClusterDiff,
  IClusterStrategy,
  ControlTreatmentClusterResult,
} from '../lib/Types';
import type {NormalizedTraceElement} from './TraceElement';

import fs from 'fs';
import config from '../lib/Config';
import info from '../lib/Console';
import serializer from '../lib/Serializer';
import utils from '../lib/Utils';
import NumericSet from '../lib/heap-data/utils/NumericSet';
import {EdgeRecord, NodeRecord} from './TraceElement';
import TraceSimilarityStrategy from './strategies/TraceSimilarityStrategy';
import TraceAsClusterStrategy from './strategies/TraceAsClusterStrategy';
import MLTraceSimilarityStrategy from './strategies/MLTraceSimilarityStrategy';
import {lastNodeFromTrace} from './ClusterUtils';
import TraceSampler from '../lib/TraceSampler';

type AggregateNodeCb = (
  ids: HeapNodeIdSet,
  snapshot: IHeapSnapshot,
  checkCb: (node: IHeapNode) => boolean,
  calculateCb: (node: IHeapNode) => number,
) => number;

// sync up with html/intern/js/webspeed/memlab/lib/LeakCluster.js and
// html/intern/js/webspeed/memlab/lib/MemLabTraceSimilarity.js

export default class NormalizedTrace {
  private trace: NormalizedTraceElement[];
  private traceSummary: string;
  constructor(
    p: LeakTracePathItem | null = null,
    snapshot: IHeapSnapshot | null = null,
  ) {
    if (!p) {
      this.trace = [];
      this.traceSummary = '';
    } else {
      this.trace = NormalizedTrace.pathToTrace(p, {
        untilFirstDetachedDOMElem: true,
      });
      this.traceSummary = snapshot
        ? serializer.summarizePath(p, new NumericSet(), snapshot)
        : '';
    }
  }

  static getPathLastNode(
    p: LeakTracePathItem,
    options: {
      untilFirstDetachedDOMElem?: boolean;
    } = {},
  ): Optional<IHeapNode> {
    const skipRest = !!options.untilFirstDetachedDOMElem;
    const shouldSkip = (node: IHeapNode) => {
      // only consider the trace from GC root to the first detached element
      // NOTE: do not use utils.isDetachedDOMNode, which relies on
      //       the fact that p.node is a HeapNode
      return (
        skipRest &&
        node.name.startsWith('Detached ') &&
        node.name !== 'Detached InternalNode'
      );
    };
    let curItem: Optional<LeakTracePathItem> = p;
    while (curItem.next) {
      if (curItem.node) {
        if (shouldSkip(curItem.node)) {
          break;
        }
      }
      curItem = curItem.next;
    }
    return curItem?.node;
  }

  // convert path to leak trace
  static pathToTrace(
    p: LeakTracePathItem,
    options: {
      untilFirstDetachedDOMElem?: boolean;
    } = {},
  ): NormalizedTraceElement[] {
    const skipRest = !!options.untilFirstDetachedDOMElem;
    const shouldSkip = (node: IHeapNode) => {
      // only consider the trace from GC root to the first detached element
      // NOTE: do not use utils.isDetachedDOMNode, which relies on
      //       the fact that p.node is a HeapNode
      return (
        skipRest &&
        node.name.startsWith('Detached ') &&
        node.name !== 'Detached InternalNode'
      );
    };
    const trace = [];
    let curItem: Optional<LeakTracePathItem> = p;
    while (curItem) {
      if (curItem.node) {
        trace.push(new NodeRecord(curItem.node));
        if (shouldSkip(curItem.node)) {
          break;
        }
      }
      if (curItem.edge) {
        trace.push(new EdgeRecord(curItem.edge));
      }
      curItem = curItem.next;
    }
    return trace;
  }

  // convert leak trace to path
  static traceToPath(trace: Optional<LeakTrace>): LeakTracePathItem {
    if (!trace) {
      return {};
    }
    let p: LeakTracePathItem = {};
    for (let i = trace.length - 1; i >= 0; --i) {
      const item = trace[i];
      if (item.kind === 'edge') {
        p.edge = item as EdgeRecord;
      }
      if (item.kind === 'node') {
        p.node = item as NodeRecord;
        p = {next: p};
      }
    }
    return p.next || {};
  }

  getTraceSummary(): string {
    return this.traceSummary;
  }

  static addLeakedNodeToCluster(
    cluster: TraceCluster,
    path: LeakTracePathItem,
  ): void {
    const leakedNode = utils.getLeakedNode(path);
    if (!cluster.leakedNodeIds) {
      cluster.leakedNodeIds = new NumericSet();
    }
    if (leakedNode) {
      cluster.leakedNodeIds.add(leakedNode.id);
    }
  }

  static calculateClusterRetainedSize(
    cluster: TraceCluster,
    snapshot: IHeapSnapshot,
    aggregateDominatorMetrics: AggregateNodeCb,
  ): number {
    if (!cluster.leakedNodeIds) {
      return 0;
    }
    return (cluster.retainedSize = aggregateDominatorMetrics(
      cluster.leakedNodeIds,
      snapshot,
      () => true,
      (node: IHeapNode) => node.retainedSize,
    ));
  }

  static getSamplePathMaxLength(paths: LeakTracePathItem[]): number {
    const lengthArr = paths.map(p => utils.getLeakTracePathLength(p));
    return Math.max(30, utils.getNumberAtPercentile(lengthArr, 80));
  }

  static samplePaths(paths: LeakTracePathItem[]): LeakTracePathItem[] {
    const maxCount = config.maxSamplesForClustering;
    if (paths.length <= maxCount) {
      return [...paths];
    }
    const sampler = new TraceSampler(paths.length);
    const ret = [];
    const samplePathMaxLength = NormalizedTrace.getSamplePathMaxLength(paths);
    if (config.verbose) {
      info.lowLevel(` Sample Trace's Max Length: ${samplePathMaxLength}`);
    }
    paths = paths.filter(
      p => utils.getLeakTracePathLength(p) <= samplePathMaxLength,
    );
    for (const p of paths) {
      if (sampler.sample()) {
        ret.push(p);
      } else {
        // force sample objects with non-trvial self size
        const lastNode = NormalizedTrace.getPathLastNode(p);
        if (lastNode && lastNode.self_size >= 100000) {
          ret.push(p);
        }
      }
    }
    if (config.verbose) {
      info.lowLevel(`Number of samples after sampling: ${ret.length}.`);
    }
    return ret;
  }

  private static diffTraces(
    newTraces: LeakTrace[],
    existingTraces: LeakTrace[], // existing representative traces
    option: {strategy?: IClusterStrategy} = {},
  ): TraceDiff {
    const strategy =
      option.strategy ??
      config.clusterStrategy ??
      new TraceSimilarityStrategy();
    return strategy.diffTraces(newTraces, existingTraces);
  }

  static diffClusters(
    newClusters: TraceCluster[],
    existingClusters: TraceCluster[],
  ): TraceClusterDiff {
    info.overwrite('Diffing clusters');

    // build trace to cluster map
    const traceToClusterMap = new Map();
    const newTraces: LeakTrace[] = [];
    const convertOption = {untilFirstDetachedDOMElem: true};
    for (const cluster of newClusters) {
      const trace = NormalizedTrace.pathToTrace(cluster.path, convertOption);
      newTraces.push(trace);
      traceToClusterMap.set(trace, cluster);
    }
    const existingTraces: LeakTrace[] = [];
    for (const cluster of existingClusters) {
      const trace = NormalizedTrace.pathToTrace(cluster.path, convertOption);
      existingTraces.push(trace);
      traceToClusterMap.set(trace, cluster);
    }

    // differing representative traces in existing clusters vs new traces
    // and calculate which representative traces are stale
    // and which new traces should form new clusters
    const traceDiff = NormalizedTrace.diffTraces(newTraces, existingTraces);
    const {staleClusters, clustersToAdd, allClusters} = traceDiff;

    // map trace to cluster
    const traceToCluster = (trace: LeakTrace) => {
      if (!traceToClusterMap.has(trace)) {
        throw utils.haltOrThrow('trace to cluster mapping failed');
      }
      return traceToClusterMap.get(trace);
    };

    if (config.isContinuousTest) {
      info.lowLevel(`${staleClusters.length} stale clusters`);
      info.lowLevel(`${clustersToAdd.length} new clusters`);
      info.lowLevel(`${allClusters.length} clusters in total`);
    }

    return {
      staleClusters: staleClusters.map(traceToCluster),
      clustersToAdd: clustersToAdd.map(traceToCluster),
      allClusters: allClusters.map(cluster => cluster.map(traceToCluster)),
    };
  }

  static clusterLeakTraces(leakTraces: LeakTrace[]): Record<string, string> {
    const {allClusters} = NormalizedTrace.diffTraces(leakTraces, [], {
      strategy: config.isMLClustering
        ? new MLTraceSimilarityStrategy()
        : void 0,
    });

    return NormalizedTrace.clusteredLeakTracesToRecord(allClusters);
  }

  static clusteredLeakTracesToRecord(
    allClusters: LeakTrace[][],
  ): Record<string, string> {
    const labaledLeakTraces = allClusters.reduce<Record<string, string>>(
      (acc, bucket) => {
        const lastNodeFromFirstTrace = lastNodeFromTrace(bucket[0]);
        bucket.map(lastNodeFromTrace).forEach(lastNodeInTrace => {
          if (lastNodeInTrace.id == null || lastNodeFromFirstTrace.id == null) {
            throw new Error('node id not found in last node of the leak trace');
          }
          acc[lastNodeInTrace.id] = String(lastNodeFromFirstTrace.id);
        });
        return acc;
      },
      {},
    );
    return labaledLeakTraces;
  }

  static filterClusters(clusters: TraceCluster[]): TraceCluster[] {
    if (config.clusterRetainedSizeThreshold <= 0) {
      return clusters;
    }
    return clusters.filter(
      cluster =>
        (cluster.retainedSize ?? Infinity) >
        config.clusterRetainedSizeThreshold,
    );
  }

  static clusterPaths(
    paths: LeakTracePathItem[],
    snapshot: IHeapSnapshot,
    aggregateDominatorMetrics: AggregateNodeCb,
    option: {strategy?: IClusterStrategy} = {},
  ): TraceCluster[] {
    info.overwrite('Clustering leak traces');
    if (paths.length === 0) {
      info.midLevel('No leaks found');
      return [];
    }
    // sample paths if there are too many
    paths = this.samplePaths(paths);

    // build trace to path map
    const traceToPathMap = new Map();
    const traces = [];
    for (const p of paths) {
      const trace = NormalizedTrace.pathToTrace(p, {
        untilFirstDetachedDOMElem: true,
      });
      traceToPathMap.set(trace, p);
      traces.push(trace);
    }
    // cluster traces
    const {allClusters} = NormalizedTrace.diffTraces(traces, [], option);
    // construct TraceCluster from clustering result
    let clusters: TraceCluster[] = allClusters.map((traces: LeakTrace[]) => {
      const representativeTrace = traces[0];
      const cluster: TraceCluster = {
        path: traceToPathMap.get(representativeTrace),
        count: traces.length,
        snapshot,
        retainedSize: 0,
      };
      // add representative object id if there is one
      const lastNode = representativeTrace[representativeTrace.length - 1];
      if ('id' in lastNode) {
        cluster.id = lastNode.id;
      }
      traces.forEach((trace: LeakTrace) => {
        NormalizedTrace.addLeakedNodeToCluster(
          cluster,
          traceToPathMap.get(trace),
        );
      });
      this.calculateClusterRetainedSize(
        cluster,
        snapshot,
        aggregateDominatorMetrics,
      );
      return cluster;
    });
    clusters = NormalizedTrace.filterClusters(clusters);
    clusters.sort((c1, c2) => (c2.retainedSize ?? 0) - (c1.retainedSize ?? 0));
    return clusters;
  }

  private static buildTraceToPathMap(
    paths: LeakTracePathItem[],
  ): Map<NormalizedTraceElement[], LeakTracePathItem> {
    const traceToPathMap = new Map();
    for (const p of paths) {
      const trace = NormalizedTrace.pathToTrace(p, {
        untilFirstDetachedDOMElem: true,
      });
      traceToPathMap.set(trace, p);
    }
    return traceToPathMap;
  }

  private static pushLeakPathToCluster(
    traceToPathMap: Map<NormalizedTraceElement[], LeakTracePathItem>,
    trace: NormalizedTraceElement[],
    cluster: TraceCluster,
    pathToSnapshotMap: Map<LeakTracePathItem, IHeapSnapshot>,
  ): void {
    // if this is a control path, update control cluster
    const curPath = traceToPathMap.get(trace) as LeakTracePathItem;
    const snapshot = pathToSnapshotMap.get(curPath);
    if ((cluster.count as number) === 0) {
      cluster.path = curPath;
      cluster.snapshot = snapshot;
      // add representative object id if there is one
      const lastNode = trace[trace.length - 1];
      if ('id' in lastNode) {
        cluster.id = lastNode.id;
      }
    }
    cluster.count = (cluster.count as number) + 1;
    // node ids are only meaningful in the snapshot they come from
    if (cluster.snapshot === snapshot) {
      NormalizedTrace.addLeakedNodeToCluster(cluster, curPath);
    }
  }

  private static initEmptyCluster(): TraceCluster {
    return {
      path: {} as LeakTracePathItem,
      count: 0,
      retainedSize: 0,
      leakedNodeIds: new NumericSet(),
    };
  }

  static clusterControlTreatmentPaths(
    leakPathsFromControlRuns: LeakTracePathItem[][],
    controlSnapshots: IHeapSnapshot[],
    leakPathsFromTreatmentRuns: LeakTracePathItem[][],
    treatmentSnapshots: IHeapSnapshot[],
    aggregateDominatorMetrics: AggregateNodeCb,
    option: {strategy?: IClusterStrategy} = {},
  ): ControlTreatmentClusterResult {
    const result: ControlTreatmentClusterResult = {
      controlLikelyOrOnlyClusters: [],
      treatmentOnlyClusters: [],
      treatmentLikelyClusters: [],
      hybridClusters: [],
    };
    info.overwrite('Clustering leak traces');
    const totalControlPaths = leakPathsFromControlRuns.reduce(
      (count, leakPaths) => count + leakPaths.length,
      0,
    );
    const totalTreatmentPaths = leakPathsFromTreatmentRuns.reduce(
      (count, leakPaths) => count + leakPaths.length,
      0,
    );
    if (totalControlPaths === 0 && totalTreatmentPaths === 0) {
      info.midLevel('No leaks found');
      return result;
    }
    // sample paths if there are too many
    const flattenedLeakPathsFromControlRuns = leakPathsFromControlRuns.reduce(
      (arr, leakPaths) => [...arr, ...leakPaths],
      [],
    );
    const controlPaths = this.samplePaths(flattenedLeakPathsFromControlRuns);
    const pathsForEachTreatmentGroup = leakPathsFromTreatmentRuns.map(
      (treatmentPaths: LeakTracePathItem[]) => this.samplePaths(treatmentPaths),
    );

    // build control trace to control path map
    const controlTraceToPathMap =
      NormalizedTrace.buildTraceToPathMap(controlPaths);
    const controlTraces = Array.from(controlTraceToPathMap.keys());
    // build treatment trace to treatment path maps
    // we need to know the mapping to each treatment group
    // to figure out if a trace cluster contains traces from all treatment groups
    const treatmentTraceToPathMaps = pathsForEachTreatmentGroup.map(
      treatmentPaths => NormalizedTrace.buildTraceToPathMap(treatmentPaths),
    );
    const treatmentTraceToPathMap = new Map();
    const treatmentTraces: NormalizedTraceElement[][] = [];
    for (const map of treatmentTraceToPathMaps) {
      for (const [key, value] of map.entries()) {
        treatmentTraceToPathMap.set(key, value);
        treatmentTraces.push(key);
      }
    }

    // cluster traces from both the control group and the treatment group
    const {allClusters} = NormalizedTrace.diffTraces(
      [...controlTraces, ...treatmentTraces],
      [],
      option,
    );

    // each run has its own heap snapshot
    const pathToSnapshotMap = new Map<LeakTracePathItem, IHeapSnapshot>();
    leakPathsFromControlRuns.forEach((paths, i) =>
      paths.forEach(p => pathToSnapshotMap.set(p, controlSnapshots[i])),
    );
    leakPathsFromTreatmentRuns.forEach((paths, i) =>
      paths.forEach(p => pathToSnapshotMap.set(p, treatmentSnapshots[i])),
    );

    // construct TraceCluster from clustering result
    allClusters.forEach((traces: LeakTrace[]) => {
      const controlCluster = NormalizedTrace.initEmptyCluster();
      const treatmentCluster = NormalizedTrace.initEmptyCluster();
      // a set containing each the treatment group that
      // has at least one trace in this cluster
      const treatmentSetWithClusterTrace = new Set();
      for (const trace of traces) {
        const normalizedTrace = trace as NormalizedTraceElement[];
        if (controlTraceToPathMap.has(normalizedTrace)) {
          NormalizedTrace.pushLeakPathToCluster(
            controlTraceToPathMap,
            normalizedTrace,
            controlCluster,
            pathToSnapshotMap,
          );
        } else {
          for (let i = 0; i < treatmentTraceToPathMaps.length; ++i) {
            if (treatmentTraceToPathMaps[i].has(normalizedTrace)) {
              treatmentSetWithClusterTrace.add(i);
              break;
            }
          }
          NormalizedTrace.pushLeakPathToCluster(
            treatmentTraceToPathMap,
            normalizedTrace,
            treatmentCluster,
            pathToSnapshotMap,
          );
        }
      }
      const controlClusterSize = controlCluster.count ?? 0;
      const treatmentClusterSize = treatmentCluster.count ?? 0;
      // calculate aggregated cluster size for control cluster
      if (controlClusterSize > 0) {
        this.calculateClusterRetainedSize(
          controlCluster,
          controlCluster.snapshot as IHeapSnapshot,
          aggregateDominatorMetrics,
        );
      }
      // calculate aggregated cluster size for treatment cluster
      if (treatmentClusterSize > 0) {
        this.calculateClusterRetainedSize(
          treatmentCluster,
          treatmentCluster.snapshot as IHeapSnapshot,
          aggregateDominatorMetrics,
        );
      }
      if (
        controlClusterSize === 0 &&
        treatmentSetWithClusterTrace.size === leakPathsFromTreatmentRuns.length
      ) {
        // only when the leak cluster consists of traces from all treatment groups
        result.treatmentOnlyClusters.push(treatmentCluster);
      } else if (controlClusterSize === 0) {
        // when the leak cluster consists of traces from
        // some but not all of treatment groups
        result.treatmentLikelyClusters.push(treatmentCluster);
      } else if (treatmentClusterSize === 0) {
        // when the leak cluster consists of traces from any of the control groups
        result.controlLikelyOrOnlyClusters.push(controlCluster);
      } else {
        result.hybridClusters.push({
          control: controlCluster,
          treatment: treatmentCluster,
        });
      }
    });
    result.treatmentOnlyClusters = NormalizedTrace.filterClusters(
      result.treatmentOnlyClusters,
    );
    result.treatmentLikelyClusters = NormalizedTrace.filterClusters(
      result.treatmentLikelyClusters,
    );
    result.controlLikelyOrOnlyClusters = NormalizedTrace.filterClusters(
      result.controlLikelyOrOnlyClusters,
    );
    result.treatmentOnlyClusters.sort(
      (c1, c2) => (c2.retainedSize ?? 0) - (c1.retainedSize ?? 0),
    );
    result.treatmentLikelyClusters.sort(
      (c1, c2) => (c2.retainedSize ?? 0) - (c1.retainedSize ?? 0),
    );
    result.controlLikelyOrOnlyClusters.sort(
      (c1, c2) => (c2.retainedSize ?? 0) - (c1.retainedSize ?? 0),
    );
    result.hybridClusters.sort(
      (g1, g2) =>
        (g2.control.retainedSize ?? 0) +
        (g2.treatment.retainedSize ?? 0) -
        (g1.control.retainedSize ?? 0) -
        (g1.treatment.retainedSize ?? 0),
    );
    return result;
  }

  static generateUnClassifiedClusters(
    paths: LeakTracePathItem[],
    snapshot: IHeapSnapshot,
    aggregateDominatorMetrics: AggregateNodeCb,
  ): TraceCluster[] {
    return this.clusterPaths(paths, snapshot, aggregateDominatorMetrics, {
      strategy: new TraceAsClusterStrategy(),
    });
  }

  static loadCluster(): NormalizedTrace[] {
    let ret = [] as NormalizedTrace[];
    const file = config.traceClusterFile;
    if (!fs.existsSync(file)) {
      return ret;
    }
    try {
      const content = fs.readFileSync(file, {encoding: 'utf8'});
      ret = JSON.parse(content);
    } catch (ex) {
      throw utils.haltOrThrow(utils.getError(ex));
    }
    return ret;
  }

  static saveCluster(clusters: NormalizedTrace[]): void {
    const file = config.traceClusterFile;
    const content = JSON.stringify(clusters, null, 2);
    fs.writeFileSync(file, content, {encoding: 'utf8'});
  }
}
