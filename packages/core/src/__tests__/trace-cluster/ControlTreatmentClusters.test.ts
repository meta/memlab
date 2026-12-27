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
  IHeapEdge,
  IHeapNode,
  IHeapSnapshot,
  LeakTracePathItem,
} from '../../lib/Types';
import NormalizedTrace from '../../trace-cluster/TraceBucket';

type Run = {snapshot: IHeapSnapshot; paths: LeakTracePathItem[]};

// a run that leaks one object per id, all with the same retainer trace
function createRun(sizeById: Record<number, number>): Run {
  const snapshot = {
    getNodeById: (id: number) =>
      id in sizeById ? {id, retainedSize: sizeById[id]} : null,
  } as unknown as IHeapSnapshot;
  const paths = Object.keys(sizeById).map(id => ({
    node: {id: 1, name: 'Window', type: 'native'} as IHeapNode,
    edge: {name_or_index: 'cache', type: 'property'} as IHeapEdge,
    next: {node: {id: Number(id), name: 'Leak', type: 'object'} as IHeapNode},
  }));
  return {snapshot, paths};
}

// fails on ids that are not in the snapshot
function sumRetainedSize(ids: HeapNodeIdSet, snapshot: IHeapSnapshot): number {
  return Array.from(ids).reduce(
    (sum, id) => sum + (snapshot.getNodeById(id) as IHeapNode).retainedSize,
    0,
  );
}

function cluster(control: Run[], treatment: Run[]) {
  return NormalizedTrace.clusterControlTreatmentPaths(
    control.map(run => run.paths),
    control.map(run => run.snapshot),
    treatment.map(run => run.paths),
    treatment.map(run => run.snapshot),
    sumRetainedSize,
  );
}

test('sizes a cluster from several runs with the snapshot its ids are from', () => {
  const runs = [createRun({11: 100, 13: 200}), createRun({21: 5, 23: 7})];

  const [treatmentCluster] = cluster([], runs).treatmentOnlyClusters;
  expect(treatmentCluster.count).toBe(4);
  expect(treatmentCluster.retainedSize).toBe(300);
  expect(treatmentCluster.snapshot).toBe(runs[0].snapshot);

  const [controlCluster] = cluster(runs, []).controlLikelyOrOnlyClusters;
  expect(controlCluster.count).toBe(4);
  expect(controlCluster.retainedSize).toBe(300);
});

test('sizes a cluster that is missing from the first run', () => {
  const runs = [createRun({}), createRun({21: 5, 23: 7})];
  const [treatmentCluster] = cluster([], runs).treatmentLikelyClusters;
  expect(treatmentCluster.retainedSize).toBe(12);
  expect(treatmentCluster.snapshot).toBe(runs[1].snapshot);
});
