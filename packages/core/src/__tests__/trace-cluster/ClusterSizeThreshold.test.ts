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
  IHeapEdge,
  IHeapNode,
  IHeapSnapshot,
  LeakTracePathItem,
} from '../../lib/Types';
import config from '../../lib/Config';
import NormalizedTrace from '../../trace-cluster/TraceBucket';
import TraceAsClusterStrategy from '../../trace-cluster/strategies/TraceAsClusterStrategy';

afterEach(() => {
  config.clusterRetainedSizeThreshold = 0;
});

function createPath(id: number): LeakTracePathItem {
  return {
    node: {id: 1, name: 'Window', type: 'native'} as IHeapNode,
    edge: {name_or_index: 'cache', type: 'property'} as IHeapEdge,
    next: {node: {id, name: 'Leak', type: 'object'} as IHeapNode},
  };
}

// each path is a cluster, with its node id as the retained size
function getTreatmentOnlySizes(ids: number[]) {
  const {treatmentOnlyClusters} = NormalizedTrace.clusterControlTreatmentPaths(
    [],
    [],
    [ids.map(createPath)],
    [{} as IHeapSnapshot],
    nodeIds => Array.from(nodeIds)[0],
    {strategy: new TraceAsClusterStrategy()},
  );
  return treatmentOnlyClusters.map(cluster => cluster.retainedSize);
}

test('control and treatment clusters respect the retained size threshold', () => {
  expect(getTreatmentOnlySizes([10, 5000, 20])).toEqual([5000, 20, 10]);
  config.clusterRetainedSizeThreshold = 1000;
  expect(getTreatmentOnlySizes([10, 5000, 20])).toEqual([5000]);
});
