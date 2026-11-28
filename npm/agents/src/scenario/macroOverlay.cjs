'use strict';

// External recorders can retain transient CDK body/container indexes. Do not
// generalize arbitrary XPath expressions or reinterpret PTK's native locators.
function overlayPaths(step = {}) {
  if (!['zest', 'side', 'xml', 'chrome-recorder'].includes(step.source && step.source.format)
      || !(step.type === 'click' || (step.type === 'scroll' && (!step.scrollMode || step.scrollMode === 'intoView')))) return [];
  return [...new Set((step.locators || []).filter(locator => locator.type === 'xpath')
    .map(locator => String(locator.value || ''))
    .filter(value => /^\/html\/body\/div\[\d+\]\/div\[\d+\]\/(?:[a-zA-Z][\w-]*(?:\[\d+\])?\/)*[a-zA-Z][\w-]*(?:\[\d+\])?$/.test(value))
    .map(value => value.replace(/^\/html\/body\/div\[\d+\]\/div\[\d+\]\//, '/html/body/div/div/')))];
}

// Serialized into the selected frame. Selection and action share the same
// resolver; validation and DOM action run synchronously, without a retargeting
// Playwright locator or a catch-and-click retry.
function overlayOperation({ paths, pinned = null, action = null }) {
  const targets = new Set();
  for (const path of paths) {
    const result = document.evaluate(path, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let index = 0; index < result.snapshotLength; index++) {
      const element = result.snapshotItem(index);
      if (!element || !element.isConnected || !element.closest) continue;
      if (!element.closest('.cdk-overlay-container .cdk-overlay-pane')) continue;
      const target = element.closest('button,a,input,textarea,select,[role="button"],[role="menuitem"]') || element;
      if (!target.closest('.cdk-overlay-container .cdk-overlay-pane')) continue;
      const rect = target.getBoundingClientRect();
      const style = getComputedStyle(target);
      if (!rect.width || !rect.height || !target.getClientRects().length
          || style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || style.pointerEvents === 'none'
          || target.matches(':disabled') || target.closest('[inert],[aria-disabled="true"]')) continue;
      targets.add(target);
    }
  }
  const target = targets.size === 1 ? targets.values().next().value : null;
  if (!action) return target;
  if (!target || target !== pinned || !pinned.isConnected) throw new Error('Macro overlay target changed or is ambiguous.');
  if (action === 'click') target.click();
  else if (action === 'scroll') target.scrollIntoView({block:'nearest',inline:'nearest'});
  else throw new Error('Unsupported macro overlay action.');
  return true;
}

async function findOverlay(root, paths) {
  if (!paths.length) return null;
  const handle = await root.evaluateHandle(overlayOperation, { paths });
  if (!handle.asElement()) { await handle.dispose(); return null; }
  return { overlayHandle: handle, paths, root };
}

async function performOverlay(selection, action) {
  try {
    await selection.root.evaluate(overlayOperation, {paths:selection.paths,pinned:selection.overlayHandle,action});
  } finally { await selection.overlayHandle.dispose(); }
}

module.exports = { overlayPaths, overlayOperation, findOverlay, performOverlay };
