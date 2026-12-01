/* @generated */
/* @nolint */
/**
 * @license MemLab
 * MIT License
 * 
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 * 
 */
(function webpackUniversalModuleDefinition(root, factory) {
	if(typeof exports === 'object' && typeof module === 'object')
		module.exports = factory();
	else if(typeof define === 'function' && define.amd)
		define([], factory);
	else if(typeof exports === 'object')
		exports["MemLens"] = factory();
	else
		root["MemLens"] = factory();
})(self, () => {
return /******/ (() => { // webpackBootstrap
/******/ 	"use strict";
/******/ 	var __webpack_modules__ = ({

/***/ 346
(__unused_webpack_module, exports) {

var __webpack_unused_export__;

/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */
__webpack_unused_export__ = ({ value: true });
exports.config = exports.of = exports.lF = void 0;
// Performance Configuration
exports.lF = {
    scanIntervalMs: 1000,
    maxComponentStackDepth: 100,
    memoryMeasurementIntervalMs: 5000,
};
// Feature Flags
exports.of = {
    enableMutationObserver: true,
    enableMemoryTracking: true,
    enableComponentStack: true,
    enableConsoleLogs: window === null || window === void 0 ? void 0 : window.TEST_MEMORY_SCAN,
};
// overall Config
exports.config = {
    performance: exports.lF,
    features: exports.of,
};


/***/ },

/***/ 54
(__unused_webpack_module, exports, __webpack_require__) {


var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var _DOMObserver_instances, _DOMObserver_elementCount, _DOMObserver_detachedElementCount, _DOMObserver_mutationObserver, _DOMObserver_trackedElements, _DOMObserver_trackedElementSet, _DOMObserver_consolidateInterval, _DOMObserver_observeCallback, _DOMObserver_onMutations, _DOMObserver_shadowRoots, _DOMObserver_originalAttachShadow, _DOMObserver_patchedAttachShadow, _DOMObserver_patchAttachShadow, _DOMObserver_unpatchAttachShadow, _DOMObserver_consolidateElementRefs, _DOMObserver_getTotalDOMElementCount, _DOMObserver_getDetachedElementCount, _DOMObserver_gatherAllElementsInRemovedSubtree;
Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.DOMObserver = void 0;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */
const weak_ref_utils_1 = __webpack_require__(313);
const visual_utils_1 = __webpack_require__(498);
// if false, we only capture the top-most element of a removed subtree
const CAPTURE_ALL_REMOVED_ELEMENTS = true;
const IS_WEAK_REF_NATIVE = (0, weak_ref_utils_1.isWeakAPINative)();
const IS_MUTATION_OBSERVER_SUPPORTED = window.MutationObserver !== undefined;
class DOMObserver {
    constructor(onMutations) {
        _DOMObserver_instances.add(this);
        _DOMObserver_elementCount.set(this, void 0);
        _DOMObserver_detachedElementCount.set(this, void 0);
        _DOMObserver_mutationObserver.set(this, void 0);
        _DOMObserver_trackedElements.set(this, void 0);
        _DOMObserver_trackedElementSet.set(this, void 0);
        _DOMObserver_consolidateInterval.set(this, void 0);
        _DOMObserver_observeCallback.set(this, void 0);
        _DOMObserver_onMutations.set(this, void 0);
        _DOMObserver_shadowRoots.set(this, new WeakMap());
        _DOMObserver_originalAttachShadow.set(this, void 0);
        _DOMObserver_patchedAttachShadow.set(this, void 0);
        __classPrivateFieldSet(this, _DOMObserver_onMutations, onMutations, "f");
        __classPrivateFieldSet(this, _DOMObserver_elementCount, 0, "f");
        __classPrivateFieldSet(this, _DOMObserver_detachedElementCount, 0, "f");
        __classPrivateFieldSet(this, _DOMObserver_trackedElements, [], "f");
        __classPrivateFieldSet(this, _DOMObserver_trackedElementSet, new WeakSet(), "f");
        __classPrivateFieldSet(this, _DOMObserver_observeCallback, [], "f");
        this.startMonitoring();
    }
    register(callback) {
        __classPrivateFieldGet(this, _DOMObserver_observeCallback, "f").push(callback);
    }
    startMonitoring() {
        if (!IS_WEAK_REF_NATIVE || !IS_MUTATION_OBSERVER_SUPPORTED) {
            return;
        }
        if (__classPrivateFieldGet(this, _DOMObserver_mutationObserver, "f") != null) {
            return;
        }
        __classPrivateFieldSet(this, _DOMObserver_mutationObserver, new MutationObserver(mutationsList => {
            var _a;
            const newlyAdded = [];
            const updateCallback = (node) => {
                if (node == null) {
                    return;
                }
                if (node.nodeType != Node.ELEMENT_NODE) {
                    return;
                }
                const element = node;
                if ((0, visual_utils_1.isVisualizerElement)(element)) {
                    return;
                }
                if (true) {
                    for (const ref of __classPrivateFieldGet(this, _DOMObserver_instances, "m", _DOMObserver_gatherAllElementsInRemovedSubtree).call(this, element)) {
                        newlyAdded.push(ref);
                    }
                }
                else // removed by dead control flow
{}
            };
            mutationsList.forEach(mutation => {
                mutation.removedNodes.forEach(updateCallback);
            });
            (_a = __classPrivateFieldGet(this, _DOMObserver_onMutations, "f")) === null || _a === void 0 ? void 0 : _a.call(this, mutationsList);
            __classPrivateFieldGet(this, _DOMObserver_observeCallback, "f").forEach(cb => cb(newlyAdded));
        }), "f");
        const waitForBodyAndObserve = () => {
            var _a;
            if (document.body) {
                // observe changes in DOM tree
                (_a = __classPrivateFieldGet(this, _DOMObserver_mutationObserver, "f")) === null || _a === void 0 ? void 0 : _a.observe(document.body, {
                    childList: true, // Detect direct additions/removals
                    subtree: true, // Observe all descendants
                });
            }
            else {
                setTimeout(waitForBodyAndObserve, 0);
            }
        };
        waitForBodyAndObserve();
        __classPrivateFieldGet(this, _DOMObserver_instances, "m", _DOMObserver_patchAttachShadow).call(this);
        // starts consolidating removedElements weak references;
        __classPrivateFieldSet(this, _DOMObserver_consolidateInterval, window.setInterval(() => {
            __classPrivateFieldGet(this, _DOMObserver_instances, "m", _DOMObserver_consolidateElementRefs).call(this);
        }, 3000), "f");
    }
    /** Watch a shadow root's subtree the way document.body is watched */
    observe(root) {
        var _a;
        (_a = __classPrivateFieldGet(this, _DOMObserver_mutationObserver, "f")) === null || _a === void 0 ? void 0 : _a.observe(root, { childList: true, subtree: true });
    }
    /** The shadow root of `element`, including closed ones seen being attached */
    getShadowRoot(element) {
        var _a;
        return (_a = element.shadowRoot) !== null && _a !== void 0 ? _a : __classPrivateFieldGet(this, _DOMObserver_shadowRoots, "f").get(element);
    }
    stopMonitoring() {
        __classPrivateFieldGet(this, _DOMObserver_instances, "m", _DOMObserver_unpatchAttachShadow).call(this);
        if (__classPrivateFieldGet(this, _DOMObserver_mutationObserver, "f") != null) {
            __classPrivateFieldGet(this, _DOMObserver_mutationObserver, "f").disconnect();
            __classPrivateFieldSet(this, _DOMObserver_mutationObserver, null, "f");
        }
        if (__classPrivateFieldGet(this, _DOMObserver_consolidateInterval, "f") != null) {
            window.clearInterval(__classPrivateFieldGet(this, _DOMObserver_consolidateInterval, "f"));
            __classPrivateFieldSet(this, _DOMObserver_consolidateInterval, null, "f");
        }
        __classPrivateFieldSet(this, _DOMObserver_trackedElements, [], "f");
        __classPrivateFieldSet(this, _DOMObserver_trackedElementSet, new WeakSet(), "f");
        __classPrivateFieldSet(this, _DOMObserver_observeCallback, [], "f");
    }
    getDOMElements() {
        return [...__classPrivateFieldGet(this, _DOMObserver_trackedElements, "f")];
    }
    getStats() {
        try {
            __classPrivateFieldSet(this, _DOMObserver_elementCount, __classPrivateFieldGet(this, _DOMObserver_instances, "m", _DOMObserver_getTotalDOMElementCount).call(this), "f");
            __classPrivateFieldSet(this, _DOMObserver_detachedElementCount, __classPrivateFieldGet(this, _DOMObserver_instances, "m", _DOMObserver_getDetachedElementCount).call(this), "f");
        }
        catch (ex) {
            // do nothing
        }
        return {
            elements: __classPrivateFieldGet(this, _DOMObserver_elementCount, "f"),
            detachedElements: __classPrivateFieldGet(this, _DOMObserver_detachedElementCount, "f"),
        };
    }
}
exports.DOMObserver = DOMObserver;
_DOMObserver_elementCount = new WeakMap(), _DOMObserver_detachedElementCount = new WeakMap(), _DOMObserver_mutationObserver = new WeakMap(), _DOMObserver_trackedElements = new WeakMap(), _DOMObserver_trackedElementSet = new WeakMap(), _DOMObserver_consolidateInterval = new WeakMap(), _DOMObserver_observeCallback = new WeakMap(), _DOMObserver_onMutations = new WeakMap(), _DOMObserver_shadowRoots = new WeakMap(), _DOMObserver_originalAttachShadow = new WeakMap(), _DOMObserver_patchedAttachShadow = new WeakMap(), _DOMObserver_instances = new WeakSet(), _DOMObserver_patchAttachShadow = function _DOMObserver_patchAttachShadow() {
    if (typeof Element.prototype.attachShadow !== 'function') {
        return;
    }
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const original = Element.prototype.attachShadow;
    __classPrivateFieldSet(this, _DOMObserver_originalAttachShadow, original, "f");
    __classPrivateFieldSet(this, _DOMObserver_patchedAttachShadow, function (init) {
        const root = original.call(this, init);
        __classPrivateFieldGet(self, _DOMObserver_shadowRoots, "f").set(this, root);
        self.observe(root);
        return root;
    }, "f");
    Element.prototype.attachShadow = __classPrivateFieldGet(this, _DOMObserver_patchedAttachShadow, "f");
}, _DOMObserver_unpatchAttachShadow = function _DOMObserver_unpatchAttachShadow() {
    if (__classPrivateFieldGet(this, _DOMObserver_patchedAttachShadow, "f") != null &&
        Element.prototype.attachShadow === __classPrivateFieldGet(this, _DOMObserver_patchedAttachShadow, "f") &&
        __classPrivateFieldGet(this, _DOMObserver_originalAttachShadow, "f") != null) {
        Element.prototype.attachShadow = __classPrivateFieldGet(this, _DOMObserver_originalAttachShadow, "f");
    }
    __classPrivateFieldSet(this, _DOMObserver_patchedAttachShadow, null, "f");
}, _DOMObserver_consolidateElementRefs = function _DOMObserver_consolidateElementRefs() {
    const consolidatedList = [];
    const trackedElements = new Set();
    for (const ref of __classPrivateFieldGet(this, _DOMObserver_trackedElements, "f")) {
        const element = ref.deref();
        if (element != null && !trackedElements.has(element)) {
            consolidatedList.push(ref);
            trackedElements.add(element);
        }
    }
    __classPrivateFieldSet(this, _DOMObserver_trackedElements, consolidatedList, "f");
}, _DOMObserver_getTotalDOMElementCount = function _DOMObserver_getTotalDOMElementCount() {
    var _a, _b;
    return (__classPrivateFieldSet(this, _DOMObserver_elementCount, (_b = (_a = document === null || document === void 0 ? void 0 : document.getElementsByTagName('*')) === null || _a === void 0 ? void 0 : _a.length) !== null && _b !== void 0 ? _b : 0, "f"));
}, _DOMObserver_getDetachedElementCount = function _DOMObserver_getDetachedElementCount() {
    let count = 0;
    for (const ref of __classPrivateFieldGet(this, _DOMObserver_trackedElements, "f")) {
        const element = ref.deref();
        if (element && element.isConnected === false) {
            ++count;
        }
    }
    return (__classPrivateFieldSet(this, _DOMObserver_detachedElementCount, count, "f"));
}, _DOMObserver_gatherAllElementsInRemovedSubtree = function _DOMObserver_gatherAllElementsInRemovedSubtree(node) {
    const queue = [node];
    const visited = new Set();
    const newlyAdded = [];
    while (queue.length > 0) {
        const current = queue.pop();
        if (current == null || visited.has(current)) {
            continue;
        }
        if ((current === null || current === void 0 ? void 0 : current.nodeType) !== Node.ELEMENT_NODE) {
            continue;
        }
        const element = current;
        if ((0, visual_utils_1.isVisualizerElement)(element)) {
            continue;
        }
        visited.add(element);
        if (!__classPrivateFieldGet(this, _DOMObserver_trackedElementSet, "f").has(element)) {
            const ref = new WeakRef(element);
            __classPrivateFieldGet(this, _DOMObserver_trackedElements, "f").push(ref);
            __classPrivateFieldGet(this, _DOMObserver_trackedElementSet, "f").add(element);
            newlyAdded.push(ref);
        }
        const list = element.childNodes;
        for (let i = 0; i < list.length; ++i) {
            queue.push(list[i]);
        }
    }
    return newlyAdded;
};


/***/ },

/***/ 953
(__unused_webpack_module, exports, __webpack_require__) {


var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var _EventListenerTracker_instances, _EventListenerTracker_listenerMap, _EventListenerTracker_globalListeners, _EventListenerTracker_detachedListeners, _EventListenerTracker_originalAddEventListener, _EventListenerTracker_originalRemoveEventListener, _EventListenerTracker_patchedAddEventListener, _EventListenerTracker_patchedRemoveEventListener, _EventListenerTracker_isActive, _EventListenerTracker_refCount, _EventListenerTracker_patchEventListeners, _EventListenerTracker_recordAdd, _EventListenerTracker_recordRemove, _EventListenerTracker_forgetWhenBrowserRemoves, _EventListenerTracker_forgetEntry, _EventListenerTracker_isTracked, _EventListenerTracker_getListeners, _EventListenerTracker_setListeners, _EventListenerTracker_deleteListeners, _EventListenerTracker_unpatchEventListeners;
Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.EventListenerTracker = void 0;
const react_fiber_utils_1 = __webpack_require__(737);
const weak_ref_utils_1 = __webpack_require__(313);
function getGlobalTargetName(target) {
    if (typeof window !== 'undefined' && target === window) {
        return 'window';
    }
    if (typeof document !== 'undefined' && target === document) {
        return 'document';
    }
    return null;
}
// The first stack frame outside MemLens: [0] is the message, [1] this
// function, [2] #recordAdd, [3] the addEventListener wrapper, [4] its caller.
function getCallSite() {
    var _a, _b, _c, _d;
    const frames = (_b = (_a = new Error().stack) === null || _a === void 0 ? void 0 : _a.split('\n')) !== null && _b !== void 0 ? _b : [];
    return (_d = (_c = frames[4]) === null || _c === void 0 ? void 0 : _c.trim().replace(/^at /, '')) !== null && _d !== void 0 ? _d : '<unknown>';
}
// The DOM identifies a listener by its type, callback and capture flag;
// every other option is ignored when matching.
function getCapture(options) {
    return typeof options === 'boolean' ? options : Boolean(options === null || options === void 0 ? void 0 : options.capture);
}
function isSameListener(entry, type, listener, capture) {
    return (entry.type === type &&
        entry.capture === capture &&
        entry.cb.deref() === listener);
}
class EventListenerTracker {
    constructor() {
        _EventListenerTracker_instances.add(this);
        _EventListenerTracker_listenerMap.set(this, void 0);
        // listeners on window and document, which outlive every component, so a
        // listener added on mount and not removed on unmount accumulates here
        _EventListenerTracker_globalListeners.set(this, new Map());
        _EventListenerTracker_detachedListeners.set(this, void 0);
        _EventListenerTracker_originalAddEventListener.set(this, void 0);
        _EventListenerTracker_originalRemoveEventListener.set(this, void 0);
        _EventListenerTracker_patchedAddEventListener.set(this, null);
        _EventListenerTracker_patchedRemoveEventListener.set(this, null);
        _EventListenerTracker_isActive.set(this, true);
        _EventListenerTracker_refCount.set(this, 0);
        __classPrivateFieldSet(this, _EventListenerTracker_listenerMap, new weak_ref_utils_1.WeakMapPlus({ fallback: 'noop', cleanupMs: 100 }), "f");
        __classPrivateFieldSet(this, _EventListenerTracker_detachedListeners, new Map(), "f");
        __classPrivateFieldSet(this, _EventListenerTracker_originalAddEventListener, EventTarget.prototype.addEventListener, "f");
        __classPrivateFieldSet(this, _EventListenerTracker_originalRemoveEventListener, EventTarget.prototype.removeEventListener, "f");
        __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_patchEventListeners).call(this);
    }
    /**
     * Returns the shared tracker. Every acquire() must be paired with one
     * release(); the tracker is destroyed when the last user releases it.
     */
    static acquire() {
        var _a, _b;
        if (!EventListenerTracker.instance) {
            EventListenerTracker.instance = new EventListenerTracker();
        }
        __classPrivateFieldSet(_a = EventListenerTracker.instance, _EventListenerTracker_refCount, (_b = __classPrivateFieldGet(_a, _EventListenerTracker_refCount, "f"), ++_b), "f");
        return EventListenerTracker.instance;
    }
    release() {
        var _a;
        if (__classPrivateFieldSet(this, _EventListenerTracker_refCount, (_a = __classPrivateFieldGet(this, _EventListenerTracker_refCount, "f"), --_a), "f") <= 0) {
            this.destroy();
        }
    }
    /**
     * Live listeners on window and document, grouped by target, type and the
     * call site that added them, largest groups first.
     */
    getGlobalListenerSites() {
        var _a;
        const sites = new Map();
        for (const [target, listeners] of __classPrivateFieldGet(this, _EventListenerTracker_globalListeners, "f")) {
            const targetName = getGlobalTargetName(target);
            if (targetName == null) {
                continue;
            }
            for (const listener of listeners) {
                if (listener.cb.deref() == null) {
                    continue;
                }
                const site = (_a = listener.site) !== null && _a !== void 0 ? _a : '<unknown>';
                const key = `${targetName}\u0000${listener.type}\u0000${site}`;
                const group = sites.get(key);
                if (group != null) {
                    ++group.count;
                }
                else {
                    sites.set(key, {
                        target: targetName,
                        type: listener.type,
                        site,
                        count: 1,
                    });
                }
            }
        }
        return [...sites.values()].sort((a, b) => b.count - a.count);
    }
    addListener(el, type, cb, options) {
        el.addEventListener(type, cb, options);
    }
    removeListener(el, type, cb, options) {
        el.removeEventListener(type, cb, options);
    }
    scan(getComponentName) {
        const detachedListeners = new Map();
        for (const [el, listeners] of __classPrivateFieldGet(this, _EventListenerTracker_listenerMap, "f").entries()) {
            if (el instanceof Element && !el.isConnected) {
                for (const listener of listeners) {
                    // Skip if the callback has been garbage collected
                    if (!listener.cb.deref())
                        continue;
                    const componentName = getComponentName(new WeakRef(el));
                    if (!detachedListeners.has(componentName)) {
                        detachedListeners.set(componentName, []);
                    }
                    const groups = detachedListeners.get(componentName);
                    let group = groups === null || groups === void 0 ? void 0 : groups.find(g => g.type === listener.type);
                    if (!group) {
                        group = {
                            type: listener.type,
                            count: 0,
                            entries: [],
                        };
                        groups === null || groups === void 0 ? void 0 : groups.push(group);
                    }
                    group.count++;
                    group.entries.push(new WeakRef(listener));
                }
            }
        }
        __classPrivateFieldSet(this, _EventListenerTracker_detachedListeners, detachedListeners, "f");
        return detachedListeners;
    }
    getDetachedListeners() {
        return __classPrivateFieldGet(this, _EventListenerTracker_detachedListeners, "f");
    }
    destroy() {
        __classPrivateFieldSet(this, _EventListenerTracker_isActive, false, "f");
        __classPrivateFieldSet(this, _EventListenerTracker_refCount, 0, "f");
        __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_unpatchEventListeners).call(this);
        __classPrivateFieldGet(this, _EventListenerTracker_listenerMap, "f").destroy();
        __classPrivateFieldGet(this, _EventListenerTracker_globalListeners, "f").clear();
        __classPrivateFieldGet(this, _EventListenerTracker_detachedListeners, "f").clear();
        EventListenerTracker.instance = null;
    }
}
exports.EventListenerTracker = EventListenerTracker;
_EventListenerTracker_listenerMap = new WeakMap(), _EventListenerTracker_globalListeners = new WeakMap(), _EventListenerTracker_detachedListeners = new WeakMap(), _EventListenerTracker_originalAddEventListener = new WeakMap(), _EventListenerTracker_originalRemoveEventListener = new WeakMap(), _EventListenerTracker_patchedAddEventListener = new WeakMap(), _EventListenerTracker_patchedRemoveEventListener = new WeakMap(), _EventListenerTracker_isActive = new WeakMap(), _EventListenerTracker_refCount = new WeakMap(), _EventListenerTracker_instances = new WeakSet(), _EventListenerTracker_patchEventListeners = function _EventListenerTracker_patchEventListeners() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    EventTarget.prototype.addEventListener = __classPrivateFieldSet(this, _EventListenerTracker_patchedAddEventListener, function (type, listener, options) {
        __classPrivateFieldGet(self, _EventListenerTracker_originalAddEventListener, "f").call(this, type, listener, options);
        // a MemLens failure must never break the app's call
        try {
            __classPrivateFieldGet(self, _EventListenerTracker_instances, "m", _EventListenerTracker_recordAdd).call(self, this, type, listener, options);
        }
        catch (_a) {
            // ignore
        }
    }, "f");
    EventTarget.prototype.removeEventListener =
        __classPrivateFieldSet(this, _EventListenerTracker_patchedRemoveEventListener, function (type, listener, options) {
            __classPrivateFieldGet(self, _EventListenerTracker_originalRemoveEventListener, "f").call(this, type, listener, options);
            try {
                __classPrivateFieldGet(self, _EventListenerTracker_instances, "m", _EventListenerTracker_recordRemove).call(self, this, type, listener, options);
            }
            catch (_a) {
                // ignore
            }
        }, "f");
}, _EventListenerTracker_recordAdd = function _EventListenerTracker_recordAdd(target, type, listener, options) {
    var _a, _b;
    // a null listener is valid and the browser ignores it
    if (!__classPrivateFieldGet(this, _EventListenerTracker_isActive, "f") || listener == null || !__classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_isTracked).call(this, target)) {
        return;
    }
    const capture = getCapture(options);
    const optionsObject = typeof options === 'object' ? options : null;
    // the browser does not add a listener whose signal is already aborted
    if ((_a = optionsObject === null || optionsObject === void 0 ? void 0 : optionsObject.signal) === null || _a === void 0 ? void 0 : _a.aborted) {
        return;
    }
    const listeners = (_b = __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_getListeners).call(this, target)) !== null && _b !== void 0 ? _b : [];
    // the browser ignores a listener that is already registered
    if (listeners.some(e => isSameListener(e, type, listener, capture))) {
        return;
    }
    const entry = {
        type,
        cb: new WeakRef(listener),
        capture,
    };
    if (target instanceof Element) {
        const fiber = (0, react_fiber_utils_1.getFiberNodeFromElement)(target);
        entry.fiber = fiber ? new WeakRef(fiber) : undefined;
    }
    else {
        entry.site = getCallSite();
    }
    listeners.push(entry);
    __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_setListeners).call(this, target, listeners);
    __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_forgetWhenBrowserRemoves).call(this, target, entry, optionsObject);
}, _EventListenerTracker_recordRemove = function _EventListenerTracker_recordRemove(target, type, listener, options) {
    var _a;
    if (!__classPrivateFieldGet(this, _EventListenerTracker_isActive, "f") || !__classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_isTracked).call(this, target)) {
        return;
    }
    const capture = getCapture(options);
    const entry = (_a = __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_getListeners).call(this, target)) === null || _a === void 0 ? void 0 : _a.find(e => isSameListener(e, type, listener, capture));
    if (entry != null) {
        __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_forgetEntry).call(this, new WeakRef(target), entry);
    }
}, _EventListenerTracker_forgetWhenBrowserRemoves = function _EventListenerTracker_forgetWhenBrowserRemoves(target, entry, options) {
    if (options == null) {
        return;
    }
    const targetRef = new WeakRef(target);
    const forget = () => __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_forgetEntry).call(this, targetRef, entry);
    if (options.once) {
        // added after the app's listener, so it runs right after it
        __classPrivateFieldGet(this, _EventListenerTracker_originalAddEventListener, "f").call(target, entry.type, forget, {
            capture: entry.capture,
            once: true,
        });
    }
    if (options.signal != null) {
        __classPrivateFieldGet(this, _EventListenerTracker_originalAddEventListener, "f").call(options.signal, 'abort', forget, {
            once: true,
        });
    }
}, _EventListenerTracker_forgetEntry = function _EventListenerTracker_forgetEntry(targetRef, entry) {
    const target = targetRef.deref();
    if (target == null) {
        return;
    }
    const listeners = __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_getListeners).call(this, target);
    if (listeners == null) {
        return;
    }
    const index = listeners.indexOf(entry);
    if (index !== -1) {
        listeners.splice(index, 1);
    }
    if (listeners.length === 0) {
        __classPrivateFieldGet(this, _EventListenerTracker_instances, "m", _EventListenerTracker_deleteListeners).call(this, target);
    }
}, _EventListenerTracker_isTracked = function _EventListenerTracker_isTracked(target) {
    return target instanceof Element || getGlobalTargetName(target) != null;
}, _EventListenerTracker_getListeners = function _EventListenerTracker_getListeners(target) {
    return target instanceof Element
        ? __classPrivateFieldGet(this, _EventListenerTracker_listenerMap, "f").get(target)
        : __classPrivateFieldGet(this, _EventListenerTracker_globalListeners, "f").get(target);
}, _EventListenerTracker_setListeners = function _EventListenerTracker_setListeners(target, listeners) {
    if (target instanceof Element) {
        __classPrivateFieldGet(this, _EventListenerTracker_listenerMap, "f").set(target, listeners);
    }
    else {
        __classPrivateFieldGet(this, _EventListenerTracker_globalListeners, "f").set(target, listeners);
    }
}, _EventListenerTracker_deleteListeners = function _EventListenerTracker_deleteListeners(target) {
    if (target instanceof Element) {
        __classPrivateFieldGet(this, _EventListenerTracker_listenerMap, "f").delete(target);
    }
    else {
        __classPrivateFieldGet(this, _EventListenerTracker_globalListeners, "f").delete(target);
    }
}, _EventListenerTracker_unpatchEventListeners = function _EventListenerTracker_unpatchEventListeners() {
    // Code that patched these methods after MemLens calls through to the
    // MemLens wrappers. Restoring the originals would drop its patch, so in
    // that case the wrappers stay in place and only stop tracking.
    if (EventTarget.prototype.addEventListener === __classPrivateFieldGet(this, _EventListenerTracker_patchedAddEventListener, "f")) {
        EventTarget.prototype.addEventListener = __classPrivateFieldGet(this, _EventListenerTracker_originalAddEventListener, "f");
    }
    if (EventTarget.prototype.removeEventListener ===
        __classPrivateFieldGet(this, _EventListenerTracker_patchedRemoveEventListener, "f")) {
        EventTarget.prototype.removeEventListener =
            __classPrivateFieldGet(this, _EventListenerTracker_originalRemoveEventListener, "f");
    }
};
EventListenerTracker.instance = null;


/***/ },

/***/ 120
(__unused_webpack_module, exports) {


var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var _GCTracker_instances, _GCTracker_count, _GCTracker_registry, _GCTracker_heldSentinel, _GCTracker_gcsWhileHeld, _GCTracker_isDisposed, _GCTracker_armOldSentinel, _GCTracker_armYoungSentinel, _GCTracker_onCollected;
Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.GCTracker = void 0;
/**
 * Counts full (old generation) garbage collections without --expose-gc.
 *
 * A sentinel object registered in a FinalizationRegistry is reported some
 * time after the GC that collected it. A fresh, unreferenced sentinel dies in
 * the next GC of any kind, so it signals that a GC happened. The counted
 * sentinel is held until two of those GCs have passed, which moves it to the
 * old generation; after it is released, only a full GC can collect it. Each
 * time it is collected the count goes up and a new one is armed.
 *
 * The count is a lower bound: full GCs that run while a new sentinel is still
 * being held are not counted.
 */
class GCTracker {
    constructor() {
        _GCTracker_instances.add(this);
        _GCTracker_count.set(this, 0);
        _GCTracker_registry.set(this, null);
        _GCTracker_heldSentinel.set(this, null);
        _GCTracker_gcsWhileHeld.set(this, 0);
        _GCTracker_isDisposed.set(this, false);
        if (typeof FinalizationRegistry === 'undefined') {
            return;
        }
        __classPrivateFieldSet(this, _GCTracker_registry, new FinalizationRegistry(kind => __classPrivateFieldGet(this, _GCTracker_instances, "m", _GCTracker_onCollected).call(this, kind)), "f");
        __classPrivateFieldGet(this, _GCTracker_instances, "m", _GCTracker_armOldSentinel).call(this);
        __classPrivateFieldGet(this, _GCTracker_instances, "m", _GCTracker_armYoungSentinel).call(this);
    }
    isSupported() {
        return __classPrivateFieldGet(this, _GCTracker_registry, "f") != null;
    }
    /** Full GCs seen since this tracker was created */
    getCount() {
        return __classPrivateFieldGet(this, _GCTracker_count, "f");
    }
    dispose() {
        __classPrivateFieldSet(this, _GCTracker_isDisposed, true, "f");
        __classPrivateFieldSet(this, _GCTracker_heldSentinel, null, "f");
    }
}
exports.GCTracker = GCTracker;
_GCTracker_count = new WeakMap(), _GCTracker_registry = new WeakMap(), _GCTracker_heldSentinel = new WeakMap(), _GCTracker_gcsWhileHeld = new WeakMap(), _GCTracker_isDisposed = new WeakMap(), _GCTracker_instances = new WeakSet(), _GCTracker_armOldSentinel = function _GCTracker_armOldSentinel() {
    var _a;
    const sentinel = {};
    __classPrivateFieldSet(this, _GCTracker_heldSentinel, sentinel, "f");
    __classPrivateFieldSet(this, _GCTracker_gcsWhileHeld, 0, "f");
    (_a = __classPrivateFieldGet(this, _GCTracker_registry, "f")) === null || _a === void 0 ? void 0 : _a.register(sentinel, 'old');
}, _GCTracker_armYoungSentinel = function _GCTracker_armYoungSentinel() {
    var _a;
    (_a = __classPrivateFieldGet(this, _GCTracker_registry, "f")) === null || _a === void 0 ? void 0 : _a.register({}, 'young');
}, _GCTracker_onCollected = function _GCTracker_onCollected(kind) {
    var _a, _b;
    if (__classPrivateFieldGet(this, _GCTracker_isDisposed, "f")) {
        return;
    }
    if (kind === 'old') {
        __classPrivateFieldSet(this, _GCTracker_count, (_a = __classPrivateFieldGet(this, _GCTracker_count, "f"), ++_a), "f");
        __classPrivateFieldGet(this, _GCTracker_instances, "m", _GCTracker_armOldSentinel).call(this);
        return;
    }
    if (__classPrivateFieldGet(this, _GCTracker_heldSentinel, "f") != null && __classPrivateFieldSet(this, _GCTracker_gcsWhileHeld, (_b = __classPrivateFieldGet(this, _GCTracker_gcsWhileHeld, "f"), ++_b), "f") >= 2) {
        __classPrivateFieldSet(this, _GCTracker_heldSentinel, null, "f");
    }
    __classPrivateFieldGet(this, _GCTracker_instances, "m", _GCTracker_armYoungSentinel).call(this);
};


/***/ },

/***/ 302
(__unused_webpack_module, exports, __webpack_require__) {


var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", ({ value: true }));
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */
const utils = __importStar(__webpack_require__(476));
const react_fiber_utils_1 = __webpack_require__(737);
const valid_component_name_1 = __webpack_require__(847);
class ReactFiberAnalyzer {
    /**
     * Walks the fiber trees of `rootFibers` and of the roots reached from the
     * elements' fibers, and counts the detached elements in the list.
     */
    scan(elementWeakRefList, elementToComponentStack, rootFibers = []) {
        var _a;
        const visitedRootFibers = new Set();
        const components = new Set();
        const componentToFiberNodeCount = new Map();
        const detachedComponentToFiberNodeCount = new Map();
        const topDownVisited = new Set();
        const analyzedFibers = new Set();
        const fiberNodes = [];
        let totalElements = 0;
        let totalDetachedElements = 0;
        function analyzeFiber(fiberNode) {
            (0, react_fiber_utils_1.traverseFiber)(fiberNode, (fiberNode) => {
                // skip if the fiber node has already been analyzed
                if (analyzedFibers.has(fiberNode)) {
                    return true;
                }
                analyzedFibers.add(fiberNode);
                // traverse the fiber tree up to find the component name
                const displayName = (0, react_fiber_utils_1.getDisplayNameOfFiberNode)(fiberNode);
                if (displayName != null && (0, valid_component_name_1.isValidComponentName)(displayName)) {
                    components.add(displayName);
                    utils.addCountbyKey(componentToFiberNodeCount, displayName, 1);
                    return true;
                }
            }, true);
        }
        function walkTree(rootFiber) {
            if (visitedRootFibers.has(rootFiber)) {
                return;
            }
            visitedRootFibers.add(rootFiber);
            (0, react_fiber_utils_1.walkFiberTree)(rootFiber, (node) => {
                if (topDownVisited.has(node)) {
                    return false;
                }
                topDownVisited.add(node);
                fiberNodes.push(new WeakRef(node));
                analyzeFiber(node);
                return true;
            });
        }
        for (const rootFiber of rootFibers) {
            walkTree(rootFiber);
        }
        for (const weakRef of elementWeakRefList) {
            const elem = weakRef.deref();
            if (elem == null) {
                continue;
            }
            // elements stats
            ++totalElements;
            // TODO: simplify this logic
            if (!elem.isConnected) {
                if (elementToComponentStack.has(elem)) {
                    const componentStack = (_a = elementToComponentStack.get(elem)) !== null && _a !== void 0 ? _a : [];
                    // set component name
                    const component = componentStack[0];
                    elem.__component_name = component;
                    utils.addCountbyKey(detachedComponentToFiberNodeCount, component, 1);
                }
                ++totalDetachedElements;
            }
            // analyze fiber nodes
            const fiberNode = (0, react_fiber_utils_1.getFiberNodeFromElement)(elem);
            if (fiberNode == null) {
                continue;
            }
            analyzeFiber(fiberNode);
            // the tree of a fiber that was already walked needs no root lookup,
            // which walks up the whole ancestor chain
            if (topDownVisited.has(fiberNode) ||
                (fiberNode.alternate != null && topDownVisited.has(fiberNode.alternate))) {
                continue;
            }
            // try to traverse each fiber node in the entire fiber tree
            const rootFiber = (0, react_fiber_utils_1.getCurrentHostRootFiber)(fiberNode);
            if (rootFiber != null) {
                walkTree(rootFiber);
            }
        }
        topDownVisited.clear();
        analyzedFibers.clear();
        visitedRootFibers.clear();
        return {
            components,
            componentToFiberNodeCount,
            totalElements,
            totalDetachedElements,
            detachedComponentToFiberNodeCount,
            fiberNodes,
            leakedFibers: [],
        };
    }
}
exports["default"] = ReactFiberAnalyzer;


/***/ },

/***/ 282
(__unused_webpack_module, exports, __webpack_require__) {


var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var __rest = (this && this.__rest) || function (s, e) {
    var t = {};
    for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
        t[p] = s[p];
    if (s != null && typeof Object.getOwnPropertySymbols === "function")
        for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
            if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
                t[p[i]] = s[p[i]];
        }
    return t;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
var _ReactMemoryScan_instances, _ReactMemoryScan_elementWeakRefs, _ReactMemoryScan_isActivated, _ReactMemoryScan_intervalId, _ReactMemoryScan_elementToBoundingRects, _ReactMemoryScan_elementToComponentStack, _ReactMemoryScan_knownFiberNodes, _ReactMemoryScan_fiberAnalyzer, _ReactMemoryScan_isDevMode, _ReactMemoryScan_subscribers, _ReactMemoryScan_extensions, _ReactMemoryScan_scanIntervalMs, _ReactMemoryScan_domObserver, _ReactMemoryScan_eventListenerTracker, _ReactMemoryScan_isDisposed, _ReactMemoryScan_globalListenerBaseline, _ReactMemoryScan_gcTracker, _ReactMemoryScan_detachedRecords, _ReactMemoryScan_detachedElementMinGCCount, _ReactMemoryScan_unmountedFibers, _ReactMemoryScan_leakedFiberMinGCCount, _ReactMemoryScan_removalTracker, _ReactMemoryScan_removedSinceLastScan, _ReactMemoryScan_removalRectTimeMs, _ReactMemoryScan_isRemovalRectResetQueued, _ReactMemoryScan_reactRoots, _ReactMemoryScan_knownReactRoots, _ReactMemoryScan_addedSinceLastFrame, _ReactMemoryScan_isAddedRectFrameRequested, _ReactMemoryScan_log, _ReactMemoryScan_notifySubscribers, _ReactMemoryScan_notifyExtensionsBeforeScan, _ReactMemoryScan_notifyExtensionsAfterScan, _ReactMemoryScan_scanCycle, _ReactMemoryScan_updateDetachedRecords, _ReactMemoryScan_getGCSurvivedCount, _ReactMemoryScan_isConfirmedDetached, _ReactMemoryScan_isEventDriven, _ReactMemoryScan_sweepOnStart, _ReactMemoryScan_addReactRootOf, _ReactMemoryScan_getRootFibers, _ReactMemoryScan_onMutations, _ReactMemoryScan_recordAddedRects, _ReactMemoryScan_takeRemovedElements, _ReactMemoryScan_recordBeforeRemoval, _ReactMemoryScan_updateElementToComponentInfo, _ReactMemoryScan_updateUnmountedFibers, _ReactMemoryScan_getTrackedDOMRefs, _ReactMemoryScan_runGC, _ReactMemoryScan_scanEventListenerLeaks, _ReactMemoryScan_scanGlobalListenerSites;
Object.defineProperty(exports, "__esModule", ({ value: true }));
const utils = __importStar(__webpack_require__(476));
const react_fiber_analysis_1 = __importDefault(__webpack_require__(302));
const react_fiber_utils_1 = __webpack_require__(737);
const dom_observer_1 = __webpack_require__(54);
const config_1 = __webpack_require__(346);
const event_listener_tracker_1 = __webpack_require__(953);
const gc_tracker_1 = __webpack_require__(120);
const removal_tracker_1 = __webpack_require__(678);
const visual_utils_1 = __webpack_require__(498);
const DEFAULT_MIN_GC_COUNT = 1;
// Reading a rect forces a layout when the DOM changed since the last one, so
// a commit that removes many nodes one by one would force a layout per
// removal. Rects are read until this much time is spent in one synchronous
// run of removals; the rest keep the rect recorded by an earlier scan.
const REMOVAL_RECT_BUDGET_MS = 4;
// elements whose rect is recorded per animation frame after they are added
const ADDED_RECTS_PER_FRAME = 5000;
class ReactMemoryScan {
    constructor(options = {}) {
        var _a, _b, _c, _d, _e, _f;
        _ReactMemoryScan_instances.add(this);
        _ReactMemoryScan_elementWeakRefs.set(this, void 0);
        _ReactMemoryScan_isActivated.set(this, void 0);
        _ReactMemoryScan_intervalId.set(this, void 0);
        _ReactMemoryScan_elementToBoundingRects.set(this, void 0);
        _ReactMemoryScan_elementToComponentStack.set(this, void 0);
        _ReactMemoryScan_knownFiberNodes.set(this, void 0);
        _ReactMemoryScan_fiberAnalyzer.set(this, void 0);
        _ReactMemoryScan_isDevMode.set(this, void 0);
        _ReactMemoryScan_subscribers.set(this, void 0);
        _ReactMemoryScan_extensions.set(this, void 0);
        _ReactMemoryScan_scanIntervalMs.set(this, void 0);
        _ReactMemoryScan_domObserver.set(this, void 0);
        _ReactMemoryScan_eventListenerTracker.set(this, void 0);
        _ReactMemoryScan_isDisposed.set(this, void 0);
        _ReactMemoryScan_globalListenerBaseline.set(this, new Map());
        _ReactMemoryScan_gcTracker.set(this, new gc_tracker_1.GCTracker());
        _ReactMemoryScan_detachedRecords.set(this, new WeakMap());
        _ReactMemoryScan_detachedElementMinGCCount.set(this, void 0);
        _ReactMemoryScan_unmountedFibers.set(this, []);
        _ReactMemoryScan_leakedFiberMinGCCount.set(this, void 0);
        _ReactMemoryScan_removalTracker.set(this, void 0);
        _ReactMemoryScan_removedSinceLastScan.set(this, []);
        _ReactMemoryScan_removalRectTimeMs.set(this, 0);
        _ReactMemoryScan_isRemovalRectResetQueued.set(this, false);
        _ReactMemoryScan_reactRoots.set(this, []);
        _ReactMemoryScan_knownReactRoots.set(this, new WeakSet());
        _ReactMemoryScan_addedSinceLastFrame.set(this, []);
        _ReactMemoryScan_isAddedRectFrameRequested.set(this, false);
        __classPrivateFieldSet(this, _ReactMemoryScan_elementWeakRefs, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_isActivated, false, "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_elementToBoundingRects, new WeakMap(), "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_elementToComponentStack, new WeakMap(), "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_knownFiberNodes, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_eventListenerTracker, options.trackEventListenerLeaks
            ? event_listener_tracker_1.EventListenerTracker.acquire()
            : null, "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_intervalId, null, "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_isDisposed, false, "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_fiberAnalyzer, new react_fiber_analysis_1.default(), "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_isDevMode, (_a = options.isDevMode) !== null && _a !== void 0 ? _a : false, "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_subscribers, (_b = options.subscribers) !== null && _b !== void 0 ? _b : [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_extensions, (_c = options.extensions) !== null && _c !== void 0 ? _c : [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_scanIntervalMs, (_d = options.scanIntervalMs) !== null && _d !== void 0 ? _d : config_1.config.performance.scanIntervalMs, "f");
        // without GC detection every reachable detached element is reported
        __classPrivateFieldSet(this, _ReactMemoryScan_detachedElementMinGCCount, __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").isSupported()
            ? ((_e = options.detachedElementMinGCCount) !== null && _e !== void 0 ? _e : DEFAULT_MIN_GC_COUNT)
            : 0, "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_removalTracker, options.captureOnRemoval === false
            ? null
            : new removal_tracker_1.RemovalTracker(elements => __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_recordBeforeRemoval).call(this, elements)), "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_leakedFiberMinGCCount, __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").isSupported()
            ? ((_f = options.leakedFiberMinGCCount) !== null && _f !== void 0 ? _f : DEFAULT_MIN_GC_COUNT)
            : 0, "f");
    }
    subscribe(callback) {
        __classPrivateFieldGet(this, _ReactMemoryScan_subscribers, "f").push(callback);
        return () => this.unsubscribe(callback);
    }
    unsubscribe(callback) {
        __classPrivateFieldSet(this, _ReactMemoryScan_subscribers, __classPrivateFieldGet(this, _ReactMemoryScan_subscribers, "f").filter(cb => cb !== callback), "f");
    }
    registerExtension(extension) {
        __classPrivateFieldGet(this, _ReactMemoryScan_extensions, "f").push(extension);
        return () => this.unregisterExtension(extension);
    }
    unregisterExtension(extension) {
        __classPrivateFieldSet(this, _ReactMemoryScan_extensions, __classPrivateFieldGet(this, _ReactMemoryScan_extensions, "f").filter(e => e !== extension), "f");
    }
    start() {
        var _a;
        if (__classPrivateFieldGet(this, _ReactMemoryScan_isDisposed, "f")) {
            console.warn('[Memory] ReactMemoryScan has been disposed and cannot be started again');
            return;
        }
        __classPrivateFieldSet(this, _ReactMemoryScan_isActivated, true, "f");
        if (__classPrivateFieldGet(this, _ReactMemoryScan_intervalId, "f") != null) {
            return;
        }
        (_a = __classPrivateFieldGet(this, _ReactMemoryScan_removalTracker, "f")) === null || _a === void 0 ? void 0 : _a.install();
        __classPrivateFieldSet(this, _ReactMemoryScan_intervalId, setInterval(__classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_scanCycle).bind(this), __classPrivateFieldGet(this, _ReactMemoryScan_scanIntervalMs, "f")), "f");
        if (config_1.config.features.enableMutationObserver) {
            if (__classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f") == null) {
                __classPrivateFieldSet(this, _ReactMemoryScan_domObserver, new dom_observer_1.DOMObserver(records => __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_onMutations).call(this, records)), "f");
                // NOTE: do not update the fiber or component information here
                // with this.#domObserver.register as those elements in the delta
                // list may be unmounted or just attached and their shape and
                // component info is not correct or not set yet
            }
            __classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f").startMonitoring();
        }
        if (__classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_isEventDriven).call(this)) {
            __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_sweepOnStart).call(this);
        }
        console.log('[Memory] Tracking React and DOM memory...');
    }
    pause() {
        __classPrivateFieldSet(this, _ReactMemoryScan_isActivated, false, "f");
    }
    stop() {
        var _a;
        __classPrivateFieldSet(this, _ReactMemoryScan_isActivated, false, "f");
        // Clear the interval
        if (__classPrivateFieldGet(this, _ReactMemoryScan_intervalId, "f") !== null) {
            clearInterval(__classPrivateFieldGet(this, _ReactMemoryScan_intervalId, "f"));
            __classPrivateFieldSet(this, _ReactMemoryScan_intervalId, null, "f");
        }
        // Clear element references to allow garbage collection
        __classPrivateFieldSet(this, _ReactMemoryScan_elementWeakRefs, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_knownFiberNodes, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_unmountedFibers, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_removedSinceLastScan, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_addedSinceLastFrame, [], "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_reactRoots, [], "f");
        (_a = __classPrivateFieldGet(this, _ReactMemoryScan_removalTracker, "f")) === null || _a === void 0 ? void 0 : _a.uninstall();
        // Stop DOM observer
        if (__classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f")) {
            __classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f").stopMonitoring();
            __classPrivateFieldSet(this, _ReactMemoryScan_domObserver, null, "f");
        }
        // Clear WeakMaps to allow garbage collection
        __classPrivateFieldSet(this, _ReactMemoryScan_elementToBoundingRects, new WeakMap(), "f");
        __classPrivateFieldSet(this, _ReactMemoryScan_elementToComponentStack, new WeakMap(), "f");
        console.log('[Memory] ReactMemoryScan stopped');
    }
    dispose() {
        // Stop all monitoring
        this.stop();
        // Clear all subscribers
        __classPrivateFieldSet(this, _ReactMemoryScan_subscribers, [], "f");
        // Clean up all extensions
        for (const extension of __classPrivateFieldGet(this, _ReactMemoryScan_extensions, "f")) {
            if (extension && typeof extension.cleanup === 'function') {
                extension.cleanup();
            }
        }
        __classPrivateFieldSet(this, _ReactMemoryScan_extensions, [], "f");
        // Dispose event listener tracker if it exists
        if (__classPrivateFieldGet(this, _ReactMemoryScan_eventListenerTracker, "f")) {
            __classPrivateFieldGet(this, _ReactMemoryScan_eventListenerTracker, "f").release();
            __classPrivateFieldSet(this, _ReactMemoryScan_eventListenerTracker, null, "f");
        }
        __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").dispose();
        // Mark as disposed to prevent reuse
        __classPrivateFieldSet(this, _ReactMemoryScan_isDisposed, true, "f");
        console.log('[Memory] ReactMemoryScan disposed');
    }
    recordBoundingRectangles(elementRefs) {
        for (const elemRef of elementRefs) {
            const element = elemRef.deref();
            if (element == null || __classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").has(element)) {
                continue;
            }
            const rect = utils.getBoundingClientRect(element);
            if (rect != null) {
                __classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").set(element, rect);
            }
        }
    }
    getDetachedDOMInfo(options = {}) {
        var _a, _b;
        const detachedDOMElements = [];
        for (const weakRef of __classPrivateFieldGet(this, _ReactMemoryScan_elementWeakRefs, "f")) {
            const element = weakRef.deref();
            if (element == null || element.isConnected) {
                continue;
            }
            if (!options.includeUnconfirmed && !__classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_isConfirmedDetached).call(this, element)) {
                continue;
            }
            // add a unique id to that detach dom element
            const elem = element;
            if (elem.detachedElementId == null) {
                const elementId = ReactMemoryScan.nextElementId++;
                elem.detachedElementIdStr = `memory-id-${elementId}@`;
                elem.detachedElementId = elementId;
            }
            const componentStack = (_a = __classPrivateFieldGet(this, _ReactMemoryScan_elementToComponentStack, "f").get(element)) !== null && _a !== void 0 ? _a : [];
            detachedDOMElements.push({
                element: weakRef,
                boundingRect: __classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").get(element),
                componentStack,
                detachedAt: (_b = __classPrivateFieldGet(this, _ReactMemoryScan_detachedRecords, "f").get(element)) === null || _b === void 0 ? void 0 : _b.detachedAt,
                gcSurvivedCount: __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_getGCSurvivedCount).call(this, element),
                gcConfirmed: __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_isConfirmedDetached).call(this, element),
            });
        }
        return detachedDOMElements;
    }
    isDevMode() {
        return __classPrivateFieldGet(this, _ReactMemoryScan_isDevMode, "f");
    }
    /** GC-confirmed leaked fibers of a scan, counted per component name */
    getLeakedComponents(result) {
        var _a;
        const counts = new Map();
        for (const ref of result.leakedFibers) {
            const fiber = ref.deref();
            const name = fiber != null ? (0, react_fiber_utils_1.getDisplayNameOfFiberNode)(fiber) : null;
            if (name != null) {
                counts.set(name, ((_a = counts.get(name)) !== null && _a !== void 0 ? _a : 0) + 1);
            }
        }
        return [...counts]
            .map(([component, count]) => ({ component, count }))
            .sort((a, b) => b.count - a.count);
    }
    /**
     * Runs a scan and returns a JSON-serializable summary of it. Detached
     * elements are those that survived the configured number of full GCs,
     * longest-surviving first, up to `maxDetachedElements` (default 100).
     */
    getReport(options = {}) {
        var _a, _b, _c, _d, _e;
        const result = this.scan();
        const now = Date.now();
        const detachedElements = this.getDetachedDOMInfo()
            .map(info => {
            var _a, _b, _c, _d;
            const element = info.element.deref();
            const rect = info.boundingRect;
            return {
                id: (_a = element === null || element === void 0 ? void 0 : element.detachedElementIdStr) !== null && _a !== void 0 ? _a : '',
                tagName: (_b = element === null || element === void 0 ? void 0 : element.tagName) !== null && _b !== void 0 ? _b : '',
                componentStack: (_c = info.componentStack) !== null && _c !== void 0 ? _c : [],
                detachedForMs: info.detachedAt != null ? now - info.detachedAt : null,
                gcSurvivedCount: (_d = info.gcSurvivedCount) !== null && _d !== void 0 ? _d : 0,
                rect: rect != null
                    ? {
                        x: rect.left + rect.scrollLeft,
                        y: rect.top + rect.scrollTop,
                        width: rect.width,
                        height: rect.height,
                    }
                    : null,
            };
        })
            .sort((a, b) => {
            var _a, _b;
            return b.gcSurvivedCount - a.gcSurvivedCount ||
                ((_a = b.detachedForMs) !== null && _a !== void 0 ? _a : 0) - ((_b = a.detachedForMs) !== null && _b !== void 0 ? _b : 0);
        });
        return {
            url: location.href,
            timestamp: now,
            gcCount: (_a = result.gcCount) !== null && _a !== void 0 ? _a : 0,
            totals: {
                elements: result.totalElements,
                detachedElements: result.totalDetachedElements,
                detachedElementsSurvivingGC: (_b = result.totalDetachedElementsSurvivingGC) !== null && _b !== void 0 ? _b : 0,
                leakedFibers: result.leakedFibers.length,
            },
            detachedElements: detachedElements.slice(0, (_c = options.maxDetachedElements) !== null && _c !== void 0 ? _c : 100),
            leakedComponents: this.getLeakedComponents(result),
            eventListenerLeaks: (_d = result.eventListenerLeaks) !== null && _d !== void 0 ? _d : [],
            globalListenerSites: ((_e = result.globalListenerSites) !== null && _e !== void 0 ? _e : []).sort((a, b) => b.growth - a.growth || b.count - a.count),
        };
    }
    getCachedComponentName(elementRef) {
        var _a;
        const FALLBACK_NAME = '<Unknown>';
        const element = elementRef.deref();
        if (element == null) {
            return FALLBACK_NAME;
        }
        const componentStack = __classPrivateFieldGet(this, _ReactMemoryScan_elementToComponentStack, "f").get(element);
        if (componentStack == null) {
            return FALLBACK_NAME;
        }
        return (_a = componentStack[0]) !== null && _a !== void 0 ? _a : FALLBACK_NAME;
    }
    updateFiberNodes(fiberNodes) {
        const fibersInTree = new WeakSet();
        const currentFibers = [];
        for (const fiberRef of fiberNodes) {
            const fiber = fiberRef.deref();
            if (fiber != null) {
                fibersInTree.add(fiber);
                currentFibers.push(fiberRef);
            }
        }
        // React keeps two fibers per mounted component (current and alternate)
        // and swaps them on every commit, so either one being in the tree means
        // the component is still mounted.
        const isInTree = (fiber) => fibersInTree.has(fiber) ||
            (fiber.alternate != null && fibersInTree.has(fiber.alternate));
        const leakedFibers = [];
        for (const fiberRef of __classPrivateFieldGet(this, _ReactMemoryScan_knownFiberNodes, "f")) {
            const fiber = fiberRef.deref();
            if (fiber != null && !isInTree(fiber)) {
                leakedFibers.push(fiberRef);
            }
        }
        __classPrivateFieldSet(this, _ReactMemoryScan_knownFiberNodes, currentFibers, "f");
        __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_log).call(this, 'known fibers: ', __classPrivateFieldGet(this, _ReactMemoryScan_knownFiberNodes, "f").length);
        return __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_updateUnmountedFibers).call(this, leakedFibers);
    }
    packLeakedFibers(leakedFibers) {
        const ret = [];
        for (const leakedFiber of leakedFibers) {
            ret.push(new LeakedFiber(leakedFiber));
        }
        return ret;
    }
    scan() {
        const start = Date.now();
        __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_runGC).call(this);
        const isEventDriven = __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_isEventDriven).call(this);
        if (isEventDriven) {
            const removed = __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_takeRemovedElements).call(this);
            __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_updateElementToComponentInfo).call(this, removed);
            utils.updateWeakRefList(__classPrivateFieldGet(this, _ReactMemoryScan_elementWeakRefs, "f"), removed);
        }
        else {
            const allElements = __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_getTrackedDOMRefs).call(this);
            __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_updateElementToComponentInfo).call(this, allElements);
            this.recordBoundingRectangles(allElements);
            utils.updateWeakRefList(__classPrivateFieldGet(this, _ReactMemoryScan_elementWeakRefs, "f"), allElements);
        }
        const confirmedDetached = __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_updateDetachedRecords).call(this);
        if (isEventDriven) {
            // an element put back into the DOM is reported again if removed again
            __classPrivateFieldSet(this, _ReactMemoryScan_elementWeakRefs, __classPrivateFieldGet(this, _ReactMemoryScan_elementWeakRefs, "f").filter(ref => {
                const element = ref.deref();
                return element != null && !element.isConnected;
            }), "f");
        }
        const scanResult = __classPrivateFieldGet(this, _ReactMemoryScan_fiberAnalyzer, "f").scan(__classPrivateFieldGet(this, _ReactMemoryScan_elementWeakRefs, "f"), __classPrivateFieldGet(this, _ReactMemoryScan_elementToComponentStack, "f"), isEventDriven ? __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_getRootFibers).call(this) : []);
        if (isEventDriven) {
            scanResult.totalElements =
                utils.getDOMElementCount() + scanResult.totalDetachedElements;
        }
        const leakedFibers = this.updateFiberNodes(scanResult.fiberNodes);
        scanResult.leakedFibers = leakedFibers;
        // scan for event listener leaks
        // TODO: show the results in the UI widget
        scanResult.eventListenerLeaks = __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_scanEventListenerLeaks).call(this);
        scanResult.globalListenerSites = __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_scanGlobalListenerSites).call(this);
        scanResult.gcCount = __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").getCount();
        scanResult.totalDetachedElementsSurvivingGC = confirmedDetached;
        window.leakedFibers = this.packLeakedFibers(leakedFibers);
        const end = Date.now();
        __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_log).call(this, `scan took ${end - start}ms`);
        return scanResult;
    }
}
_ReactMemoryScan_elementWeakRefs = new WeakMap(), _ReactMemoryScan_isActivated = new WeakMap(), _ReactMemoryScan_intervalId = new WeakMap(), _ReactMemoryScan_elementToBoundingRects = new WeakMap(), _ReactMemoryScan_elementToComponentStack = new WeakMap(), _ReactMemoryScan_knownFiberNodes = new WeakMap(), _ReactMemoryScan_fiberAnalyzer = new WeakMap(), _ReactMemoryScan_isDevMode = new WeakMap(), _ReactMemoryScan_subscribers = new WeakMap(), _ReactMemoryScan_extensions = new WeakMap(), _ReactMemoryScan_scanIntervalMs = new WeakMap(), _ReactMemoryScan_domObserver = new WeakMap(), _ReactMemoryScan_eventListenerTracker = new WeakMap(), _ReactMemoryScan_isDisposed = new WeakMap(), _ReactMemoryScan_globalListenerBaseline = new WeakMap(), _ReactMemoryScan_gcTracker = new WeakMap(), _ReactMemoryScan_detachedRecords = new WeakMap(), _ReactMemoryScan_detachedElementMinGCCount = new WeakMap(), _ReactMemoryScan_unmountedFibers = new WeakMap(), _ReactMemoryScan_leakedFiberMinGCCount = new WeakMap(), _ReactMemoryScan_removalTracker = new WeakMap(), _ReactMemoryScan_removedSinceLastScan = new WeakMap(), _ReactMemoryScan_removalRectTimeMs = new WeakMap(), _ReactMemoryScan_isRemovalRectResetQueued = new WeakMap(), _ReactMemoryScan_reactRoots = new WeakMap(), _ReactMemoryScan_knownReactRoots = new WeakMap(), _ReactMemoryScan_addedSinceLastFrame = new WeakMap(), _ReactMemoryScan_isAddedRectFrameRequested = new WeakMap(), _ReactMemoryScan_instances = new WeakSet(), _ReactMemoryScan_log = function _ReactMemoryScan_log(...args) {
    if (__classPrivateFieldGet(this, _ReactMemoryScan_isDevMode, "f") && config_1.config.features.enableConsoleLogs) {
        utils.consoleLog(...args);
    }
}, _ReactMemoryScan_notifySubscribers = function _ReactMemoryScan_notifySubscribers(result) {
    for (const subscriber of __classPrivateFieldGet(this, _ReactMemoryScan_subscribers, "f")) {
        subscriber(result);
    }
    const duration = result.end - result.start;
    __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_log).call(this, 'duration: ', `${duration} ms`);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { scanner, leakedFibers, fiberNodes } = result, rest = __rest(result, ["scanner", "leakedFibers", "fiberNodes"]);
    __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_log).call(this, rest);
}, _ReactMemoryScan_notifyExtensionsBeforeScan = function _ReactMemoryScan_notifyExtensionsBeforeScan() {
    for (const extension of __classPrivateFieldGet(this, _ReactMemoryScan_extensions, "f")) {
        extension === null || extension === void 0 ? void 0 : extension.beforeScan();
    }
}, _ReactMemoryScan_notifyExtensionsAfterScan = function _ReactMemoryScan_notifyExtensionsAfterScan(result) {
    for (const extension of __classPrivateFieldGet(this, _ReactMemoryScan_extensions, "f")) {
        extension === null || extension === void 0 ? void 0 : extension.afterScan(result);
    }
}, _ReactMemoryScan_scanCycle = function _ReactMemoryScan_scanCycle() {
    if (!__classPrivateFieldGet(this, _ReactMemoryScan_isActivated, "f")) {
        return;
    }
    __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_notifyExtensionsBeforeScan).call(this);
    const start = performance.now();
    const stats = this.scan();
    const end = performance.now();
    // inform subscribers and extensions
    const analysiResult = Object.assign(Object.assign({}, stats), { start,
        end, scanner: this });
    __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_notifySubscribers).call(this, analysiResult);
    __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_notifyExtensionsAfterScan).call(this, analysiResult);
}, _ReactMemoryScan_updateDetachedRecords = function _ReactMemoryScan_updateDetachedRecords() {
    const gcCount = __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").getCount();
    let confirmed = 0;
    for (const weakRef of __classPrivateFieldGet(this, _ReactMemoryScan_elementWeakRefs, "f")) {
        const element = weakRef.deref();
        if (element == null) {
            continue;
        }
        const record = __classPrivateFieldGet(this, _ReactMemoryScan_detachedRecords, "f").get(element);
        if (element.isConnected) {
            if (record != null) {
                __classPrivateFieldGet(this, _ReactMemoryScan_detachedRecords, "f").delete(element);
            }
        }
        else if (record == null) {
            __classPrivateFieldGet(this, _ReactMemoryScan_detachedRecords, "f").set(element, {
                detachedAt: Date.now(),
                gcCountAtDetach: gcCount,
            });
            if (__classPrivateFieldGet(this, _ReactMemoryScan_detachedElementMinGCCount, "f") <= 0) {
                ++confirmed;
            }
        }
        else if (gcCount - record.gcCountAtDetach >=
            __classPrivateFieldGet(this, _ReactMemoryScan_detachedElementMinGCCount, "f")) {
            ++confirmed;
        }
    }
    return confirmed;
}, _ReactMemoryScan_getGCSurvivedCount = function _ReactMemoryScan_getGCSurvivedCount(element) {
    const record = __classPrivateFieldGet(this, _ReactMemoryScan_detachedRecords, "f").get(element);
    if (record == null) {
        return 0;
    }
    return __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").getCount() - record.gcCountAtDetach;
}, _ReactMemoryScan_isConfirmedDetached = function _ReactMemoryScan_isConfirmedDetached(element) {
    return (!element.isConnected &&
        __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_getGCSurvivedCount).call(this, element) >= __classPrivateFieldGet(this, _ReactMemoryScan_detachedElementMinGCCount, "f"));
}, _ReactMemoryScan_isEventDriven = function _ReactMemoryScan_isEventDriven() {
    var _a, _b;
    return (_b = (_a = __classPrivateFieldGet(this, _ReactMemoryScan_removalTracker, "f")) === null || _a === void 0 ? void 0 : _a.isInstalled()) !== null && _b !== void 0 ? _b : false;
}, _ReactMemoryScan_sweepOnStart = function _ReactMemoryScan_sweepOnStart() {
    const domObserver = __classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f");
    const elements = utils.getAllElements(element => {
        var _a;
        const shadowRoot = (_a = domObserver === null || domObserver === void 0 ? void 0 : domObserver.getShadowRoot(element)) !== null && _a !== void 0 ? _a : null;
        if (shadowRoot != null) {
            domObserver === null || domObserver === void 0 ? void 0 : domObserver.observe(shadowRoot);
        }
        return shadowRoot;
    });
    for (const element of elements) {
        if ((0, visual_utils_1.isVisualizerElement)(element)) {
            continue;
        }
        __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_addReactRootOf).call(this, element);
        if (!__classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").has(element)) {
            const rect = utils.getBoundingClientRect(element);
            if (rect != null) {
                __classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").set(element, rect);
            }
        }
    }
}, _ReactMemoryScan_addReactRootOf = function _ReactMemoryScan_addReactRootOf(container) {
    const root = (0, react_fiber_utils_1.getFiberRootOfContainer)(container);
    if (root != null && !__classPrivateFieldGet(this, _ReactMemoryScan_knownReactRoots, "f").has(root)) {
        __classPrivateFieldGet(this, _ReactMemoryScan_knownReactRoots, "f").add(root);
        __classPrivateFieldGet(this, _ReactMemoryScan_reactRoots, "f").push(new WeakRef(root));
    }
}, _ReactMemoryScan_getRootFibers = function _ReactMemoryScan_getRootFibers() {
    const rootFibers = [];
    __classPrivateFieldSet(this, _ReactMemoryScan_reactRoots, __classPrivateFieldGet(this, _ReactMemoryScan_reactRoots, "f").filter(ref => {
        var _a;
        const current = (_a = ref.deref()) === null || _a === void 0 ? void 0 : _a.current;
        if (current != null) {
            rootFibers.push(current);
        }
        return ref.deref() != null;
    }), "f");
    return rootFibers;
}, _ReactMemoryScan_onMutations = function _ReactMemoryScan_onMutations(records) {
    if (!__classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_isEventDriven).call(this)) {
        return;
    }
    for (const record of records) {
        if (record.addedNodes.length === 0) {
            continue;
        }
        // a root's first render appends to its container
        if (record.target instanceof Element) {
            __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_addReactRootOf).call(this, record.target);
        }
        record.addedNodes.forEach(node => {
            if (node instanceof Element) {
                __classPrivateFieldGet(this, _ReactMemoryScan_addedSinceLastFrame, "f").push(new WeakRef(node));
            }
        });
    }
    if (__classPrivateFieldGet(this, _ReactMemoryScan_addedSinceLastFrame, "f").length > 0 &&
        !__classPrivateFieldGet(this, _ReactMemoryScan_isAddedRectFrameRequested, "f")) {
        __classPrivateFieldSet(this, _ReactMemoryScan_isAddedRectFrameRequested, true, "f");
        requestAnimationFrame(() => __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_recordAddedRects).call(this));
    }
}, _ReactMemoryScan_recordAddedRects = function _ReactMemoryScan_recordAddedRects() {
    __classPrivateFieldSet(this, _ReactMemoryScan_isAddedRectFrameRequested, false, "f");
    const queue = __classPrivateFieldGet(this, _ReactMemoryScan_addedSinceLastFrame, "f");
    __classPrivateFieldSet(this, _ReactMemoryScan_addedSinceLastFrame, [], "f");
    const elements = [];
    // what is past this frame's limit, including the rest of a subtree
    const next = [];
    let index = 0;
    for (; index < queue.length; ++index) {
        if (elements.length >= ADDED_RECTS_PER_FRAME) {
            break;
        }
        const node = queue[index].deref();
        if (node === null || node === void 0 ? void 0 : node.isConnected) {
            for (const rest of (0, removal_tracker_1.collectElements)([node], elements, ADDED_RECTS_PER_FRAME)) {
                next.push(new WeakRef(rest));
            }
        }
    }
    for (const element of elements) {
        if (!__classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").has(element)) {
            const rect = utils.getBoundingClientRect(element);
            if (rect != null) {
                __classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").set(element, rect);
            }
        }
    }
    for (; index < queue.length; ++index) {
        next.push(queue[index]);
    }
    __classPrivateFieldSet(this, _ReactMemoryScan_addedSinceLastFrame, next, "f");
    if (__classPrivateFieldGet(this, _ReactMemoryScan_addedSinceLastFrame, "f").length > 0 &&
        !__classPrivateFieldGet(this, _ReactMemoryScan_isAddedRectFrameRequested, "f")) {
        __classPrivateFieldSet(this, _ReactMemoryScan_isAddedRectFrameRequested, true, "f");
        requestAnimationFrame(() => __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_recordAddedRects).call(this));
    }
}, _ReactMemoryScan_takeRemovedElements = function _ReactMemoryScan_takeRemovedElements() {
    const removed = __classPrivateFieldGet(this, _ReactMemoryScan_removedSinceLastScan, "f");
    __classPrivateFieldSet(this, _ReactMemoryScan_removedSinceLastScan, [], "f");
    if (__classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f") != null) {
        // removals the DOM wrappers do not cover, e.g. Range.deleteContents()
        removed.push(...__classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f").getDOMElements());
    }
    return removed;
}, _ReactMemoryScan_recordBeforeRemoval = function _ReactMemoryScan_recordBeforeRemoval(elements) {
    if (!__classPrivateFieldGet(this, _ReactMemoryScan_isRemovalRectResetQueued, "f")) {
        __classPrivateFieldSet(this, _ReactMemoryScan_isRemovalRectResetQueued, true, "f");
        queueMicrotask(() => {
            __classPrivateFieldSet(this, _ReactMemoryScan_removalRectTimeMs, 0, "f");
            __classPrivateFieldSet(this, _ReactMemoryScan_isRemovalRectResetQueued, false, "f");
        });
    }
    for (const element of elements) {
        if (__classPrivateFieldGet(this, _ReactMemoryScan_removalRectTimeMs, "f") < REMOVAL_RECT_BUDGET_MS) {
            const start = performance.now();
            const rect = utils.getBoundingClientRect(element);
            __classPrivateFieldSet(this, _ReactMemoryScan_removalRectTimeMs, __classPrivateFieldGet(this, _ReactMemoryScan_removalRectTimeMs, "f") + (performance.now() - start), "f");
            if (rect != null) {
                __classPrivateFieldGet(this, _ReactMemoryScan_elementToBoundingRects, "f").set(element, rect);
            }
        }
        const fiberNode = (0, react_fiber_utils_1.getFiberNodeFromElement)(element);
        if (fiberNode != null) {
            __classPrivateFieldGet(this, _ReactMemoryScan_elementToComponentStack, "f").set(element, (0, react_fiber_utils_1.getReactComponentStack)(fiberNode));
        }
        __classPrivateFieldGet(this, _ReactMemoryScan_removedSinceLastScan, "f").push(new WeakRef(element));
    }
}, _ReactMemoryScan_updateElementToComponentInfo = function _ReactMemoryScan_updateElementToComponentInfo(elements) {
    for (const elemRef of elements) {
        const element = elemRef.deref();
        if (element == null || __classPrivateFieldGet(this, _ReactMemoryScan_elementToComponentStack, "f").has(element)) {
            continue;
        }
        const fiberNode = (0, react_fiber_utils_1.getFiberNodeFromElement)(element);
        if (fiberNode == null) {
            continue;
        }
        __classPrivateFieldGet(this, _ReactMemoryScan_elementToComponentStack, "f").set(element, (0, react_fiber_utils_1.getReactComponentStack)(fiberNode));
    }
}, _ReactMemoryScan_updateUnmountedFibers = function _ReactMemoryScan_updateUnmountedFibers(newlyUnmounted) {
    const gcCount = __classPrivateFieldGet(this, _ReactMemoryScan_gcTracker, "f").getCount();
    for (const fiber of newlyUnmounted) {
        __classPrivateFieldGet(this, _ReactMemoryScan_unmountedFibers, "f").push({ fiber, gcCountAtUnmount: gcCount });
    }
    __classPrivateFieldSet(this, _ReactMemoryScan_unmountedFibers, __classPrivateFieldGet(this, _ReactMemoryScan_unmountedFibers, "f").filter(record => record.fiber.deref() != null), "f");
    const leakedFibers = __classPrivateFieldGet(this, _ReactMemoryScan_unmountedFibers, "f")
        .filter(record => gcCount - record.gcCountAtUnmount >= __classPrivateFieldGet(this, _ReactMemoryScan_leakedFiberMinGCCount, "f"))
        .map(record => record.fiber);
    __classPrivateFieldGet(this, _ReactMemoryScan_instances, "m", _ReactMemoryScan_log).call(this, 'leaked fibers: ', leakedFibers.length);
    return leakedFibers;
}, _ReactMemoryScan_getTrackedDOMRefs = function _ReactMemoryScan_getTrackedDOMRefs() {
    const removed = __classPrivateFieldGet(this, _ReactMemoryScan_removedSinceLastScan, "f");
    __classPrivateFieldSet(this, _ReactMemoryScan_removedSinceLastScan, [], "f");
    if (__classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f") == null) {
        return [...utils.getDOMElements(), ...removed];
    }
    return [
        ...utils.getDOMElements(),
        ...__classPrivateFieldGet(this, _ReactMemoryScan_domObserver, "f").getDOMElements(),
        ...removed,
    ];
}, _ReactMemoryScan_runGC = function _ReactMemoryScan_runGC() {
    if ((window === null || window === void 0 ? void 0 : window.gc) != null) {
        window.gc();
    }
}, _ReactMemoryScan_scanEventListenerLeaks = function _ReactMemoryScan_scanEventListenerLeaks() {
    if (__classPrivateFieldGet(this, _ReactMemoryScan_eventListenerTracker, "f") == null) {
        return [];
    }
    // Scan for event listener leaks
    const detachedListeners = __classPrivateFieldGet(this, _ReactMemoryScan_eventListenerTracker, "f").scan(this.getCachedComponentName.bind(this));
    const eventListenerLeaks = [];
    for (const [componentName, groups] of detachedListeners.entries()) {
        for (const group of groups) {
            eventListenerLeaks.push({
                type: group.type,
                componentName,
                count: group.count,
            });
        }
    }
    return eventListenerLeaks;
}, _ReactMemoryScan_scanGlobalListenerSites = function _ReactMemoryScan_scanGlobalListenerSites() {
    if (__classPrivateFieldGet(this, _ReactMemoryScan_eventListenerTracker, "f") == null) {
        return [];
    }
    return __classPrivateFieldGet(this, _ReactMemoryScan_eventListenerTracker, "f").getGlobalListenerSites().map(site => {
        const key = `${site.target}\u0000${site.type}\u0000${site.site}`;
        const baseline = __classPrivateFieldGet(this, _ReactMemoryScan_globalListenerBaseline, "f").get(key);
        if (baseline == null) {
            __classPrivateFieldGet(this, _ReactMemoryScan_globalListenerBaseline, "f").set(key, site.count);
        }
        return Object.assign(Object.assign({}, site), { growth: site.count - (baseline !== null && baseline !== void 0 ? baseline : site.count) });
    });
};
ReactMemoryScan.nextElementId = 0;
exports["default"] = ReactMemoryScan;
class LeakedFiber {
    constructor(fiber) {
        this.leakedFiber = fiber;
    }
}


/***/ },

/***/ 678
(__unused_webpack_module, exports, __webpack_require__) {


var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var _RemovalTracker_instances, _RemovalTracker_callback, _RemovalTracker_patches, _RemovalTracker_isReporting, _RemovalTracker_apply, _RemovalTracker_report;
Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.RemovalTracker = void 0;
exports.collectElements = collectElements;
const visual_utils_1 = __webpack_require__(498);
// elements reported per removal; a larger subtree is cut off at this size
const MAX_ELEMENTS_PER_REMOVAL = 5000;
/**
 * Appends the elements in the subtrees of `nodes` to `out`, skipping
 * MemLens's own elements, until `out` holds `limit` elements. Returns the
 * roots of the subtrees it did not get to.
 */
function collectElements(nodes, out, limit = MAX_ELEMENTS_PER_REMOVAL) {
    const stack = [...nodes];
    while (stack.length > 0 && out.length < limit) {
        const node = stack.pop();
        if (node == null || node.nodeType !== Node.ELEMENT_NODE) {
            continue;
        }
        const element = node;
        if ((0, visual_utils_1.isVisualizerElement)(element)) {
            continue;
        }
        out.push(element);
        for (let child = element.lastElementChild; child;) {
            stack.push(child);
            child = child.previousElementSibling;
        }
    }
    return stack;
}
/**
 * Calls back with the elements a DOM call is about to detach, while they are
 * still attached: their position on screen and their React fiber are only
 * readable before the removal (React drops the fiber reference from a removed
 * element in its passive effects). Covers the DOM methods that remove nodes
 * (removeChild, replaceChild, remove, replaceWith, replaceChildren) and the
 * innerHTML, outerHTML and textContent setters.
 */
class RemovalTracker {
    constructor(callback) {
        _RemovalTracker_instances.add(this);
        _RemovalTracker_callback.set(this, void 0);
        _RemovalTracker_patches.set(this, []);
        _RemovalTracker_isReporting.set(this, false);
        __classPrivateFieldSet(this, _RemovalTracker_callback, callback, "f");
    }
    isInstalled() {
        return __classPrivateFieldGet(this, _RemovalTracker_patches, "f").length > 0;
    }
    install() {
        if (__classPrivateFieldGet(this, _RemovalTracker_patches, "f").length > 0 || typeof Node === 'undefined') {
            return;
        }
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const self = this;
        const childrenOf = (node) => Array.from(node.childNodes);
        const removing = [
            [Node.prototype, 'removeChild', (_, [child]) => [child]],
            [Node.prototype, 'replaceChild', (_, [, oldChild]) => [oldChild]],
            [Element.prototype, 'remove', node => [node]],
            [Element.prototype, 'replaceWith', node => [node]],
            [Element.prototype, 'replaceChildren', node => childrenOf(node)],
        ];
        for (const [target, key, getRemoved] of removing) {
            const original = Object.getOwnPropertyDescriptor(target, key);
            const method = original === null || original === void 0 ? void 0 : original.value;
            if (typeof method !== 'function') {
                continue;
            }
            const patched = Object.assign(Object.assign({}, original), { value: function (...args) {
                    __classPrivateFieldGet(self, _RemovalTracker_instances, "m", _RemovalTracker_report).call(self, () => getRemoved(this, args));
                    return method.apply(this, args);
                } });
            __classPrivateFieldGet(this, _RemovalTracker_instances, "m", _RemovalTracker_apply).call(this, {
                target,
                key,
                original: original,
                patched,
            });
        }
        const replacingSetters = [
            [Element.prototype, 'innerHTML', node => childrenOf(node)],
            [Element.prototype, 'outerHTML', node => [node]],
            [Node.prototype, 'textContent', node => childrenOf(node)],
        ];
        for (const [target, key, getRemoved] of replacingSetters) {
            const original = Object.getOwnPropertyDescriptor(target, key);
            const setter = original === null || original === void 0 ? void 0 : original.set;
            if (original == null || setter == null) {
                continue;
            }
            const patched = Object.assign(Object.assign({}, original), { set(value) {
                    __classPrivateFieldGet(self, _RemovalTracker_instances, "m", _RemovalTracker_report).call(self, () => getRemoved(this));
                    setter.call(this, value);
                } });
            __classPrivateFieldGet(this, _RemovalTracker_instances, "m", _RemovalTracker_apply).call(this, { target, key, original, patched });
        }
    }
    uninstall() {
        for (const patch of __classPrivateFieldGet(this, _RemovalTracker_patches, "f")) {
            // leave a patch installed on top of ours in place; ours stays inert
            const current = Object.getOwnPropertyDescriptor(patch.target, patch.key);
            if ((current === null || current === void 0 ? void 0 : current.value) === patch.patched.value &&
                (current === null || current === void 0 ? void 0 : current.set) === patch.patched.set) {
                Object.defineProperty(patch.target, patch.key, patch.original);
            }
        }
        __classPrivateFieldSet(this, _RemovalTracker_patches, [], "f");
        __classPrivateFieldSet(this, _RemovalTracker_callback, null, "f");
    }
}
exports.RemovalTracker = RemovalTracker;
_RemovalTracker_callback = new WeakMap(), _RemovalTracker_patches = new WeakMap(), _RemovalTracker_isReporting = new WeakMap(), _RemovalTracker_instances = new WeakSet(), _RemovalTracker_apply = function _RemovalTracker_apply(patch) {
    Object.defineProperty(patch.target, patch.key, patch.patched);
    __classPrivateFieldGet(this, _RemovalTracker_patches, "f").push(patch);
}, _RemovalTracker_report = function _RemovalTracker_report(getRemoved) {
    var _a;
    // ignore DOM calls made by the callback itself
    if (__classPrivateFieldGet(this, _RemovalTracker_isReporting, "f")) {
        return;
    }
    __classPrivateFieldSet(this, _RemovalTracker_isReporting, true, "f");
    try {
        const nodes = getRemoved().filter(node => node === null || node === void 0 ? void 0 : node.isConnected);
        if (nodes.length > 0) {
            const elements = [];
            collectElements(nodes, elements);
            if (elements.length > 0) {
                (_a = __classPrivateFieldGet(this, _RemovalTracker_callback, "f")) === null || _a === void 0 ? void 0 : _a.call(this, elements);
            }
        }
    }
    catch (_b) {
        // never let MemLens break the app's DOM call
    }
    finally {
        __classPrivateFieldSet(this, _RemovalTracker_isReporting, false, "f");
    }
};


/***/ },

/***/ 847
(__unused_webpack_module, exports) {

var __webpack_unused_export__;

/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */
__webpack_unused_export__ = ({ value: true });
exports.isValidComponentName = isValidComponentName;
const displayNameBlockList = new Set();
function isValidComponentName(name) {
    return name != null && !displayNameBlockList.has(name);
}


/***/ },

/***/ 235
(__unused_webpack_module, exports, __webpack_require__) {


var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.createReactMemoryScan = createReactMemoryScan;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */
const react_memory_scan_1 = __importDefault(__webpack_require__(282));
// import { DOMVisualizationExtension } from './extensions/dom-visualization-extension';
function createReactMemoryScan(options = {}) {
    return new react_memory_scan_1.default(options);
    // const memoryScan = new ReactMemoryScan(options);
    // const domVisualizer = new DOMVisualizationExtension(memoryScan);
    // memoryScan.registerExtension(domVisualizer);
    // return memoryScan;
}


/***/ },

/***/ 737
(__unused_webpack_module, exports, __webpack_require__) {

var __webpack_unused_export__;

__webpack_unused_export__ = ({ value: true });
exports.traverseFiber = __webpack_unused_export__ = __webpack_unused_export__ = exports.dD = __webpack_unused_export__ = exports.bv = exports.Fm = __webpack_unused_export__ = exports.JA = exports.NT = __webpack_unused_export__ = exports.UT = exports.DQ = __webpack_unused_export__ = exports.W = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = exports.$g = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = exports.IZ = exports.i$ = exports.Wb = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = void 0;
exports.getCurrentHostRootFiber = getCurrentHostRootFiber;
exports.getFiberRootOfContainer = getFiberRootOfContainer;
exports.walkFiberTree = walkFiberTree;
exports.getFiberNodeFromElement = getFiberNodeFromElement;
exports.getReactComponentStack = getReactComponentStack;
exports.getDisplayNameOfFiberNode = getDisplayNameOfFiberNode;
__webpack_unused_export__ = isFunctionalComponent;
__webpack_unused_export__ = extractReactComponentName;
const utils_1 = __webpack_require__(476);
const valid_component_name_1 = __webpack_require__(847);
__webpack_unused_export__ = 1;
__webpack_unused_export__ = 0;
__webpack_unused_export__ = 9;
__webpack_unused_export__ = 13;
__webpack_unused_export__ = 22;
__webpack_unused_export__ = 11;
__webpack_unused_export__ = 14;
__webpack_unused_export__ = 15;
exports.Wb = 5;
exports.i$ = 26;
exports.IZ = 27;
__webpack_unused_export__ = 18;
__webpack_unused_export__ = 6;
__webpack_unused_export__ = 7;
__webpack_unused_export__ = 23;
__webpack_unused_export__ = 22;
exports.$g = 3;
__webpack_unused_export__ = 0xeacf;
__webpack_unused_export__ = 'Symbol(react.concurrent_mode)';
__webpack_unused_export__ = 'Symbol(react.async_mode)';
// https://github.com/facebook/react/blob/main/packages/react-reconciler/src/ReactFiberFlags.js
__webpack_unused_export__ = 0b1;
exports.W = 0b10;
__webpack_unused_export__ = 0b10000000;
exports.DQ = 0b1000000000000;
exports.UT = 0b100;
__webpack_unused_export__ = 0b1000;
exports.NT = 0b10000;
exports.JA = 0b100000;
__webpack_unused_export__ = 0b1000000000;
exports.Fm = 0b10000000000;
exports.bv = 0b10000000000000;
__webpack_unused_export__ = exports.W |
    exports.UT |
    exports.NT |
    exports.JA |
    exports.DQ |
    exports.bv |
    exports.Fm;
/**
 * @see https://reactnative.dev/architecture/glossary#host-view-tree-and-host-view
 */
const isHostFiber = (fiber) => fiber.tag === exports.Wb ||
    // @ts-expect-error: it exists
    fiber.tag === exports.i$ ||
    // @ts-expect-error: it exists
    fiber.tag === exports.IZ ||
    typeof fiber.type === 'string';
exports.dD = isHostFiber;
const getNearestHostFiber = (fiber) => {
    let hostFiber = (0, exports.traverseFiber)(fiber, exports.dD);
    if (!hostFiber) {
        hostFiber = (0, exports.traverseFiber)(fiber, exports.dD, true);
    }
    return hostFiber;
};
__webpack_unused_export__ = getNearestHostFiber;
const getTopMostHostFiber = (fiber) => {
    let topMostHostFiber = null;
    function checkFiber(fiber) {
        if ((0, exports.dD)(fiber)) {
            topMostHostFiber = fiber;
        }
    }
    (0, exports.traverseFiber)(fiber, checkFiber, true);
    return topMostHostFiber;
};
__webpack_unused_export__ = getTopMostHostFiber;
const traverseFiber = (fiber, selector, ascending = false) => {
    if (!fiber) {
        return null;
    }
    if (selector(fiber) === true) {
        return fiber;
    }
    let next = ascending ? fiber.return : fiber.child;
    while (next) {
        const match = (0, exports.traverseFiber)(next, selector, ascending);
        if (match) {
            return match;
        }
        next = ascending ? null : next.sibling;
    }
    return null;
};
exports.traverseFiber = traverseFiber;
/**
 * Returns the current HostRoot fiber of the tree `fiber` belongs to, or null
 * when `fiber` is in a subtree that is no longer attached to a root.
 * A DOM element keeps the fiber it was created with, which after a re-render
 * may belong to the alternate tree, so walking up from it can reach the
 * alternate HostRoot; the FiberRoot always points at the current one.
 */
function getCurrentHostRootFiber(fiber) {
    var _a, _b;
    const visited = new Set();
    let top = fiber;
    while (top.return != null && !visited.has(top.return)) {
        visited.add(top);
        top = top.return;
    }
    if (top.tag !== exports.$g) {
        return null;
    }
    return (_b = (_a = top.stateNode) === null || _a === void 0 ? void 0 : _a.current) !== null && _b !== void 0 ? _b : top;
}
/**
 * Returns the React FiberRoot whose container is `element`, or null when the
 * element is not a React root container. `createRoot()` and `render()` mark
 * the container with `__reactContainer$<id>` (the HostRoot fiber it was
 * created with), and `render()` also sets `_reactRootContainer`.
 */
function getFiberRootOfContainer(element) {
    var _a, _b, _c, _d;
    for (const key of Object.getOwnPropertyNames(element)) {
        if (key.startsWith('__reactContainer$')) {
            return (_b = (_a = element[key]) === null || _a === void 0 ? void 0 : _a.stateNode) !== null && _b !== void 0 ? _b : null;
        }
        if (key === '_reactRootContainer') {
            const container = element[key];
            return (_d = (_c = container === null || container === void 0 ? void 0 : container._internalRoot) !== null && _c !== void 0 ? _c : container) !== null && _d !== void 0 ? _d : null;
        }
    }
    return null;
}
/**
 * Depth-first walk of the fiber tree below `root`, in child order.
 * `visit` returns false to skip the fiber's subtree; the walk then goes on
 * with the next sibling.
 */
function walkFiberTree(root, visit) {
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const fiber = stack.pop();
        if (fiber == null || seen.has(fiber)) {
            continue;
        }
        seen.add(fiber);
        // push the sibling first so that the child's subtree is walked before it
        if (fiber !== root && fiber.sibling != null) {
            stack.push(fiber.sibling);
        }
        if (visit(fiber) && fiber.child != null) {
            stack.push(fiber.child);
        }
    }
}
// React internal property keys
const internalKeys = [
    '__reactFiber$', // React 17+
    '__reactInternalInstance$', // React 16
    '_reactRootContainer', // React Root
];
const getOwnPropertyNames = Object.getOwnPropertyNames.bind(Object);
function getFiberNodeFromElement(element) {
    for (const prefix of internalKeys) {
        // Use Object.keys only as fallback since it's slower
        const key = getOwnPropertyNames(element).find(k => k.startsWith(prefix));
        if (key) {
            return element[key];
        }
    }
    return null;
}
function getReactComponentStack(node) {
    const stack = [];
    const visited = new Set();
    let fiber = node;
    while (fiber) {
        if (visited.has(fiber)) {
            break;
        }
        visited.add(fiber);
        const name = getDisplayNameOfFiberNode(fiber);
        if (name) {
            stack.push(name);
        }
        fiber = fiber.return;
    }
    return stack;
}
function getDisplayNameOfFiberNode(node) {
    var _a, _b, _c, _d;
    const elementType = (_a = node.type) !== null && _a !== void 0 ? _a : node.elementType;
    // Try to get name from displayName or name properties
    let displayName = (_b = elementType === null || elementType === void 0 ? void 0 : elementType.displayName) !== null && _b !== void 0 ? _b : elementType === null || elementType === void 0 ? void 0 : elementType.name;
    // Handle class components and forwardRef
    if (displayName == null) {
        if (elementType === null || elementType === void 0 ? void 0 : elementType.render) {
            // Class components
            const render = elementType === null || elementType === void 0 ? void 0 : elementType.render;
            displayName = (_c = render === null || render === void 0 ? void 0 : render.displayName) !== null && _c !== void 0 ? _c : render === null || render === void 0 ? void 0 : render.name;
        }
        else if (elementType === null || elementType === void 0 ? void 0 : elementType.type) {
            // ForwardRef components
            displayName = (_d = elementType.type.displayName) !== null && _d !== void 0 ? _d : elementType.type.name;
        }
    }
    // Handle anonymous functions
    if (!displayName && typeof elementType === 'function') {
        displayName = elementType.name;
    }
    const ret = (0, utils_1.getMeaningfulName)(extractReactComponentName(displayName));
    return (0, valid_component_name_1.isValidComponentName)(ret) ? ret : null;
}
function isFunctionalComponent(node) {
    const elementType = node === null || node === void 0 ? void 0 : node.elementType;
    return typeof elementType === 'function';
}
// dom-element [from component.react] --> component.react
function extractReactComponentName(displayName) {
    if (typeof displayName !== 'string') {
        return null;
    }
    if (!displayName.includes('[') || !displayName.includes(']')) {
        return displayName;
    }
    const startIndex = displayName.indexOf('[');
    const endIndex = displayName.indexOf(']');
    if (startIndex > endIndex) {
        return displayName;
    }
    const name = displayName.substring(startIndex + 1, endIndex);
    if (name.startsWith('from ')) {
        return name.substring('from '.length);
    }
    return name;
}


/***/ },

/***/ 476
(__unused_webpack_module, exports, __webpack_require__) {


Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.getAllElements = getAllElements;
exports.getDOMElements = getDOMElements;
exports.getDOMElementCount = getDOMElementCount;
exports.getMeaningfulName = getMeaningfulName;
exports.isMinifiedName = isMinifiedName;
exports.addCountbyKey = addCountbyKey;
exports.updateWeakRefList = updateWeakRefList;
exports.getBoundingClientRect = getBoundingClientRect;
exports.consoleLog = consoleLog;
exports.hasStartedInPage = hasStartedInPage;
exports.markStartedInPage = markStartedInPage;
const visual_utils_1 = __webpack_require__(498);
/**
 * Every element in the document and in the shadow roots reachable from it
 * (open ones, and closed ones MemLens saw being attached).
 */
function getAllElements(getShadowRoot = element => element.shadowRoot) {
    const elements = [];
    const roots = [document];
    while (roots.length > 0) {
        const root = roots.pop();
        for (const element of Array.from(root.querySelectorAll('*'))) {
            elements.push(element);
            const shadowRoot = getShadowRoot(element);
            if (shadowRoot != null) {
                roots.push(shadowRoot);
            }
        }
    }
    return elements;
}
function getDOMElements() {
    const elements = getAllElements();
    const ret = [];
    for (const element of elements) {
        if ((0, visual_utils_1.isVisualizerElement)(element)) {
            continue;
        }
        ret.push(new WeakRef(element));
    }
    return ret;
}
function getDOMElementCount() {
    const total = document.getElementsByTagName('*').length;
    const visualizerElements = document.querySelectorAll('[data-visualizer="true"]').length;
    return total - visualizerElements;
}
function getMeaningfulName(name) {
    if (name == null) {
        return null;
    }
    const isMinified = isMinifiedName(name);
    return isMinified ? null : name;
}
/**
 * Determines if a given function or class name is minified.
 *
 * @param {string} name - The function or class name to check.
 * @return {boolean} - Returns true if the name is likely minified, otherwise false.
 */
function isMinifiedName(name) {
    if (name.length >= 5) {
        return false;
    }
    // Minifiers mostly emit one- and two-character names, e.g. "a", "Zt"
    if (name.length <= 2) {
        return true;
    }
    // Names with non-alphanumeric characters (except $ and _) are unlikely to be minified
    if (/[^a-zA-Z0-9$_]/.test(name)) {
        return false;
    }
    // A three-character name is kept only when it reads as a capitalized
    // word, e.g. "App", "Nav", "Row"
    if (name.length === 3) {
        return !/^[A-Z][a-z]{2}$/.test(name);
    }
    // Minified names rarely have meaningful words (detect camelCase or PascalCase)
    const hasMeaningfulPattern = /^[A-Z][a-z]+([A-Z][a-z]*)*$|^[a-z]+([A-Z][a-z]*)*$/.test(name);
    return !hasMeaningfulPattern;
}
function addCountbyKey(map, key, count) {
    var _a;
    map.set(key, ((_a = map.get(key)) !== null && _a !== void 0 ? _a : 0) + count);
}
function updateWeakRefList(weakRefList, elementRefs) {
    consolidateWeakRefList(weakRefList);
    const set = getElementsSet(weakRefList);
    for (const elementRef of elementRefs) {
        const element = elementRef.deref();
        if (element == null || set.has(element)) {
            continue;
        }
        set.add(element);
        weakRefList.push(elementRef);
    }
    return weakRefList;
}
function getElementsSet(weakRefList) {
    const set = new Set();
    for (const weakRef of weakRefList) {
        set.add(weakRef.deref());
    }
    return set;
}
function consolidateWeakRefList(weakRefList) {
    const alternative = [];
    for (const weakRef of weakRefList) {
        const element = weakRef.deref();
        if (element == null) {
            continue;
        }
        alternative.push(weakRef);
    }
    while (weakRefList.length > 0) {
        weakRefList.pop();
    }
    for (const weakRef of alternative) {
        weakRefList.push(weakRef);
    }
    return weakRefList;
}
function getBoundingClientRect(element) {
    if (element == null) {
        return null;
    }
    if (typeof element.getBoundingClientRect !== 'function') {
        return null;
    }
    let rect = null;
    try {
        rect = element.getBoundingClientRect();
    }
    catch (_a) {
        // do nothing
    }
    if (rect == null) {
        return null;
    }
    const scrollTop = window.scrollY;
    const scrollLeft = window.scrollX;
    const ret = {};
    ret.bottom = rect.bottom;
    ret.height = rect.height;
    ret.left = rect.left;
    ret.right = rect.right;
    ret.top = rect.top;
    ret.width = rect.width;
    ret.x = rect.x;
    ret.y = rect.y;
    ret.scrollLeft = scrollLeft;
    ret.scrollTop = scrollTop;
    return ret;
}
const _console = console;
const _consoleLog = _console.log;
function consoleLog(...args) {
    _consoleLog.apply(_console, args);
}
const STARTED_IN_PAGE_KEY = '__memlens_started';
function hasStartedInPage() {
    return window[STARTED_IN_PAGE_KEY] === true;
}
function markStartedInPage() {
    window[STARTED_IN_PAGE_KEY] = true;
}


/***/ },

/***/ 313
(__unused_webpack_module, exports) {

var __webpack_unused_export__;

/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */
var _a, _b, _c;
__webpack_unused_export__ = ({ value: true });
exports.WeakMapPlus = __webpack_unused_export__ = __webpack_unused_export__ = __webpack_unused_export__ = void 0;
__webpack_unused_export__ = getNativeWeakMap;
__webpack_unused_export__ = getNativeWeakMapOrFallback;
__webpack_unused_export__ = getNativeWeakSet;
__webpack_unused_export__ = getNativeWeakSetOrFallback;
__webpack_unused_export__ = getNativeWeakRef;
__webpack_unused_export__ = getNativeWeakRefOrFallback;
__webpack_unused_export__ = isWeakMapNative;
__webpack_unused_export__ = isWeakSetNative;
__webpack_unused_export__ = isWeakRefNative;
exports.isWeakAPINative = isWeakAPINative;
const globalScope = typeof window !== 'undefined' ? window : self;
const _weakMap = (_a = globalScope.WeakMap) !== null && _a !== void 0 ? _a : null;
const _weakMapIsNative = isWeakMapNative();
const _weakSet = (_b = globalScope.WeakSet) !== null && _b !== void 0 ? _b : null;
const _weakSetIsNative = isWeakSetNative();
const _weakRef = (_c = globalScope.WeakRef) !== null && _c !== void 0 ? _c : null;
const _weakRefIsNative = isWeakRefNative();
const _weakAPIsAreNative = _weakMapIsNative && _weakSetIsNative && _weakRefIsNative;
class WeakRefNoOp {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    constructor(_targetObject) {
        // to be overridden
    }
    deref() {
        return undefined;
    }
}
__webpack_unused_export__ = WeakRefNoOp;
class WeakSetNoOp {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    constructor(_iterable) {
        // to be overridden
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    add(_value) {
        return this;
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    delete(_value) {
        return false;
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    has(_value) {
        return false;
    }
}
__webpack_unused_export__ = WeakSetNoOp;
class WeakMapNoOp {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    constructor(_iterable) {
        // to be overridden
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    delete(_key) {
        return false;
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    get(_key) {
        return undefined;
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    has(_key) {
        return false;
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    set(_key, _value) {
        return this;
    }
}
__webpack_unused_export__ = WeakMapNoOp;
function getNativeWeakMap() {
    return _weakMapIsNative ? _weakMap : null;
}
function getNativeWeakMapOrFallback() {
    return _weakMapIsNative && _weakMap ? _weakMap : WeakMapNoOp;
}
function getNativeWeakSet() {
    return _weakSetIsNative ? _weakSet : null;
}
function getNativeWeakSetOrFallback() {
    return _weakSetIsNative && _weakSet ? _weakSet : WeakSetNoOp;
}
function getNativeWeakRef() {
    return _weakRefIsNative ? _weakRef : null;
}
function getNativeWeakRefOrFallback() {
    return _weakRefIsNative && _weakRef ? _weakRef : WeakRefNoOp;
}
function normalize(input) {
    return typeof input.replace === 'function'
        ? input.replace(/\n/g, ' ').replace(/\s+/g, ' ')
        : null;
}
function isWeakMapNative() {
    return (_weakMap !== null &&
        typeof _weakMap.toString === 'function' &&
        normalize(_weakMap.toString()) === 'function WeakMap() { [native code] }');
}
function isWeakSetNative() {
    return (_weakSet !== null &&
        typeof _weakSet.toString === 'function' &&
        normalize(_weakSet.toString()) === 'function WeakSet() { [native code] }');
}
function isWeakRefNative() {
    return (_weakRef !== null &&
        typeof _weakRef.toString === 'function' &&
        normalize(_weakRef.toString()) === 'function WeakRef() { [native code] }');
}
function isWeakAPINative() {
    return _weakAPIsAreNative;
}
class WeakMapPlus {
    constructor(options = {}) {
        this.strongMap = null;
        this.noopMap = false;
        this.entriesMap = new Map();
        this.keyToId = new WeakMap();
        const { fallback = 'strong', cleanupMs = 1000 } = options;
        this.isWeak = _weakAPIsAreNative;
        this.fallbackMode = fallback;
        if (!this.isWeak) {
            if (fallback === 'strong') {
                this.strongMap = new Map();
            }
            else if (fallback === 'noop') {
                this.noopMap = true;
            }
            this.cleanupInterval = -1;
        }
        else {
            this.cleanupInterval = setInterval(() => this.cleanup(), cleanupMs);
        }
    }
    getOrCreateId(key) {
        let id = this.keyToId.get(key);
        if (!id) {
            id = Symbol();
            this.keyToId.set(key, id);
        }
        return id;
    }
    set(key, value) {
        var _a;
        if (!this.isWeak) {
            if (this.noopMap)
                return this;
            (_a = this.strongMap) === null || _a === void 0 ? void 0 : _a.set(key, value);
            return this;
        }
        const id = this.getOrCreateId(key);
        this.entriesMap.set(id, { ref: new WeakRef(key), value });
        return this;
    }
    get(key) {
        var _a, _b;
        if (!this.isWeak) {
            if (this.noopMap)
                return undefined;
            return (_a = this.strongMap) === null || _a === void 0 ? void 0 : _a.get(key);
        }
        const id = this.keyToId.get(key);
        if (!id)
            return undefined;
        const entry = this.entriesMap.get(id);
        const derefKey = (_b = entry === null || entry === void 0 ? void 0 : entry.ref) === null || _b === void 0 ? void 0 : _b.deref();
        return derefKey ? entry === null || entry === void 0 ? void 0 : entry.value : undefined;
    }
    has(key) {
        var _a, _b;
        if (!this.isWeak) {
            if (this.noopMap)
                return false;
            return (_b = (_a = this.strongMap) === null || _a === void 0 ? void 0 : _a.has(key)) !== null && _b !== void 0 ? _b : false;
        }
        const id = this.keyToId.get(key);
        if (!id)
            return false;
        const entry = this.entriesMap.get(id);
        return !!(entry && entry.ref.deref());
    }
    delete(key) {
        var _a, _b;
        if (!this.isWeak) {
            if (this.noopMap)
                return false;
            return (_b = (_a = this.strongMap) === null || _a === void 0 ? void 0 : _a.delete(key)) !== null && _b !== void 0 ? _b : false;
        }
        const id = this.keyToId.get(key);
        if (!id)
            return false;
        this.keyToId.delete(key);
        return this.entriesMap.delete(id);
    }
    *liveEntries() {
        for (const [, entry] of this.entriesMap) {
            const key = entry.ref.deref();
            if (key) {
                yield [key, entry.value];
            }
        }
    }
    entries() {
        var _a, _b;
        if (!this.isWeak) {
            if (this.noopMap)
                return [][Symbol.iterator]();
            return (_b = (_a = this.strongMap) === null || _a === void 0 ? void 0 : _a.entries()) !== null && _b !== void 0 ? _b : [][Symbol.iterator]();
        }
        return this.liveEntries();
    }
    keys() {
        return (function* (self) {
            for (const [key] of self.entries())
                yield key;
        })(this);
    }
    values() {
        return (function* (self) {
            for (const [, value] of self.entries())
                yield value;
        })(this);
    }
    [Symbol.iterator]() {
        return this.entries();
    }
    get size() {
        var _a, _b;
        if (!this.isWeak) {
            if (this.noopMap)
                return 0;
            return (_b = (_a = this.strongMap) === null || _a === void 0 ? void 0 : _a.size) !== null && _b !== void 0 ? _b : 0;
        }
        let count = 0;
        // eslint-disable-next-line
        for (const _ of this.liveEntries()) {
            count++;
        }
        return count;
    }
    getFallbackMode() {
        return this.fallbackMode;
    }
    cleanup() {
        if (!this.isWeak)
            return;
        for (const [id, entry] of this.entriesMap) {
            if (!entry.ref.deref()) {
                this.entriesMap.delete(id);
            }
        }
    }
    destroy() {
        if (this.isWeak) {
            clearInterval(this.cleanupInterval);
        }
    }
}
exports.WeakMapPlus = WeakMapPlus;


/***/ },

/***/ 498
(__unused_webpack_module, exports) {

var __webpack_unused_export__;

__webpack_unused_export__ = ({ value: true });
exports.isVisualizerElement = isVisualizerElement;
__webpack_unused_export__ = createVisualizerElement;
__webpack_unused_export__ = tryToAttachOverlay;
__webpack_unused_export__ = addTrackedListener;
__webpack_unused_export__ = removeAllListeners;
__webpack_unused_export__ = debounce;
const VISUALIZER_DATA_ATTR = 'data-visualizer';
function setVisualizerElement(element) {
    element.setAttribute(VISUALIZER_DATA_ATTR, 'true');
    element.setAttribute('data-visualcompletion', 'ignore');
}
function isVisualizerElement(element) {
    return element.getAttribute(VISUALIZER_DATA_ATTR) === 'true';
}
function createVisualizerElement(tag) {
    const element = document.createElement(tag);
    setVisualizerElement(element);
    return element;
}
function tryToAttachOverlay(overlayDiv) {
    if (document.body) {
        document.body.appendChild(overlayDiv);
    }
}
const listenerMap = new WeakMap();
function addTrackedListener(elRef, type, cb, options) {
    var _a;
    const el = elRef.deref();
    if (!el)
        return;
    el.addEventListener(type, cb, options);
    if (!listenerMap.has(el)) {
        listenerMap.set(el, []);
    }
    (_a = listenerMap.get(el)) === null || _a === void 0 ? void 0 : _a.push({ type, cb, options });
}
function removeAllListeners(elRef) {
    const el = elRef.deref();
    if (!el)
        return;
    const listeners = listenerMap.get(el);
    if (!listeners)
        return;
    for (const { type, cb, options } of listeners) {
        el.removeEventListener(type, cb, options);
    }
    listenerMap.delete(el);
}
function debounce(callback, delay) {
    let timer = null;
    return (...args) => {
        if (timer) {
            clearTimeout(timer);
        }
        timer = setTimeout(() => {
            callback(...args);
        }, delay);
    };
}


/***/ }

/******/ 	});
/************************************************************************/
/******/ 	// The module cache
/******/ 	const __webpack_module_cache__ = {};
/******/ 	
/******/ 	// The require function
/******/ 	function __webpack_require__(moduleId) {
/******/ 		// Check if module is in cache
/******/ 		const cachedModule = __webpack_module_cache__[moduleId];
/******/ 		if (cachedModule !== undefined) {
/******/ 			return cachedModule.exports;
/******/ 		}
/******/ 		// Create a new module (and put it into the cache)
/******/ 		const module = __webpack_module_cache__[moduleId] = {
/******/ 			// no module.id needed
/******/ 			// no module.loaded needed
/******/ 			exports: {}
/******/ 		};
/******/ 	
/******/ 		// Execute the module function
/******/ 		__webpack_modules__[moduleId].call(module.exports, module, module.exports, __webpack_require__);
/******/ 	
/******/ 		// Return the exports of the module
/******/ 		return module.exports;
/******/ 	}
/******/ 	
/************************************************************************/
/******/ 	
/******/ 	// startup
/******/ 	// Load entry module and return exports
/******/ 	// This entry module is referenced by other modules so it can't be inlined
/******/ 	let __webpack_exports__ = __webpack_require__(235);
/******/ 	
/******/ 	return __webpack_exports__;
/******/ })()
;
});