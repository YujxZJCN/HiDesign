'use strict';

const path = require('node:path');
const { patchExcalidrawSource } = require('./excalidraw-perf-patches.cjs');

const PATCHES_MODULE_PATH = path.resolve(__dirname, 'excalidraw-perf-patches.cjs');

module.exports = function excalidrawPerfLoader(source) {
  if (typeof this.cacheable === 'function') {
    this.cacheable(true);
  }
  if (typeof this.addBuildDependency === 'function') {
    this.addBuildDependency(__filename);
    this.addBuildDependency(PATCHES_MODULE_PATH);
  }
  const { code } = patchExcalidrawSource(source, this.resourcePath);
  return code;
};
