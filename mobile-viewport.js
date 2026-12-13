/* Keep the task editor in the visible portion of the mobile outliner. */
(function () {
  'use strict';
  var baseline = window.innerHeight;
  var frame = null;

  // Very long names scroll inside the editor. Resizing does not change the
  // selection or shift focus. Keep the caret visible when appending text.
  function fitEditor(input, bounds) {
    var available = Math.max(44, Math.floor(bounds.height - 18));
    var scroll = input.scrollTop;
    var atEnd = input.selectionEnd === input.value.length;
    input.style.maxHeight = available + 'px';
    input.style.height = 'auto';
    input.style.height = Math.min(available, input.scrollHeight) + 'px';
    input.scrollTop = atEnd ? input.scrollHeight : scroll;
  }

  function update() {
    frame = null;
    if (!document.body.classList.contains('is-mobile')) return;
    var viewport = window.visualViewport;
    var height = viewport ? viewport.height : window.innerHeight;
    var top = viewport ? viewport.offsetTop : 0;
    var input = document.activeElement;
    var editing = input && input.matches('textarea,input:not([type=checkbox]),[contenteditable=true]');
    if (!editing) baseline = Math.max(height, window.innerHeight);
    var keyboard = !!editing && (baseline - height > 100 || height <= 500);
    document.body.classList.toggle('keyboard-open', keyboard);
    var style = document.documentElement.style;
    style.setProperty('--momentum-viewport-height', height + 'px');
    style.setProperty('--momentum-viewport-top', top + 'px');

    var tree = document.getElementById('treeEl');
    if (!editing || !tree || !tree.contains(input) || !input.classList.contains('node-input')) return;
    var bounds = tree.getBoundingClientRect();
    fitEditor(input, bounds);
    var rect = input.getBoundingClientRect();
    if (rect.bottom > bounds.bottom - 10) tree.scrollTop += rect.bottom - bounds.bottom + 10;
    else if (rect.top < bounds.top + 8) tree.scrollTop -= bounds.top + 8 - rect.top;
  }

  function schedule() {
    if (frame === null) frame = requestAnimationFrame(update);
  }

  document.addEventListener('DOMContentLoaded', function () {
    // The final list height may settle after the viewport and toolbars resize.
    var tree = document.getElementById('treeEl');
    if (tree && typeof window.ResizeObserver === 'function') {
      var resize = new window.ResizeObserver(function () {
        var field = document.activeElement;
        if (field && field.classList.contains('node-input')) schedule();
      });
      resize.observe(tree);
    }
    update();
  });
  document.addEventListener('input', function (e) {
    if (e.target.classList.contains('node-input')) schedule();
  });
  document.addEventListener('focusin', schedule);
  document.addEventListener('focusout', schedule);
  window.addEventListener('resize', schedule);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', schedule);
    window.visualViewport.addEventListener('scroll', schedule);
  }
  window.addEventListener('orientationchange', function () {
    baseline = window.innerHeight;
    schedule();
  });
})();
