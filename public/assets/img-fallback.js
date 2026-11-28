(function () {
  const FALLBACK_URL = '/img/placeholder.svg';

  function applyFallback(img) {
    if (!img || img.dataset.fallbackApplied === 'true') return;
    const fallback = img.getAttribute('data-fallback') || FALLBACK_URL;
    if (img.src === window.location.origin + fallback || img.src === fallback) return;
    img.dataset.fallbackApplied = 'true';
    img.removeAttribute('srcset');
    img.removeAttribute('sizes');
    img.removeAttribute('data-fallback');
    img.src = fallback;
  }

  // Capture-phase error listener for images failing to load
  window.addEventListener(
    'error',
    function (e) {
      const target = e.target;
      if (target && target.tagName === 'IMG') {
        applyFallback(target);
      }
    },
    true
  );

  function scanExistingImages() {
    const images = document.querySelectorAll('img');
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      if (img.complete && img.naturalWidth === 0 && !img.dataset.fallbackApplied) {
        applyFallback(img);
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanExistingImages, { once: true });
  } else {
    scanExistingImages();
  }

  window.addEventListener('load', scanExistingImages, { once: true });

  // MutationObserver for dynamically added images
  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(function (mutations) {
      for (let m = 0; m < mutations.length; m++) {
        const added = mutations[m].addedNodes;
        for (let a = 0; a < added.length; a++) {
          const node = added[a];
          if (node.nodeType === 1) {
            if (node.tagName === 'IMG') {
              if (node.complete && node.naturalWidth === 0) {
                applyFallback(node);
              }
            }
            const subImgs = node.querySelectorAll ? node.querySelectorAll('img') : [];
            for (let s = 0; s < subImgs.length; s++) {
              const subImg = subImgs[s];
              if (subImg.complete && subImg.naturalWidth === 0) {
                applyFallback(subImg);
              }
            }
          }
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();
