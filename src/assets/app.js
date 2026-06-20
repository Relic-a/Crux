/**
 * Crux client-side JS — chapter paging, KaTeX, Mermaid, navigation.
 */

(function () {
  'use strict';

  // Wait for both KaTeX and Mermaid to be ready
  let katexReady = false;
  let mermaidReady = false;
  let maxWaitAttempts = 30;
  let waitAttempt = 0;

  function checkReady() {
    if (window.__katexReady || (window.renderMathInElement && window.katex)) {
      katexReady = true;
    }
    if (window.__mermaidReady || (window.mermaid && window.mermaid.run)) {
      mermaidReady = true;
    }
  }

  function initWhenReady() {
    checkReady();
    if (katexReady && mermaidReady) {
      renderEnhancements();
      return;
    }
    waitAttempt++;
    if (waitAttempt >= maxWaitAttempts) {
      // Timeout — try anyway, some CDN may have loaded late
      renderEnhancements();
      return;
    }
    setTimeout(initWhenReady, 200);
  }

  function init() {
    setupChapterPaging();
    setupSidebarToggle();
    setupKeyboardNav();
    setupChallengeReviewForms();
    initWhenReady();
  }

  function renderEnhancements() {
    renderMath();
    renderDiagrams();
  }

  // ====== KaTeX rendering ======
  function renderMath() {
    if (!window.renderMathInElement) return;
    try {
      renderMathInElement(document.getElementById('content'), {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$',  right: '$',  display: false },
        ],
        throwOnError: false,
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
        ignoredClasses: ['mermaid', 'svg-frame'],
      });
    } catch (e) {
      // Silently ignore rendering errors for robustness
    }
  }

  // ====== Mermaid rendering ======
  function renderDiagrams() {
    if (!window.mermaid) return;
    try {
      mermaid.initialize({
        startOnLoad: false,
        theme: 'dark',
        themeVariables: {
          primaryColor: '#3a2a22',
          primaryTextColor: '#f5ede3',
          lineColor: '#d65a3e',
          background: '#1a1413',
        },
      });
      const elements = document.querySelectorAll('pre.mermaid');
      if (elements.length > 0) {
        mermaid.run({ nodes: Array.from(elements) });
      }
    } catch (e) {
      // Silently ignore rendering errors
    }
  }

  // ====== Chapter paging ======
  function setupChapterPaging() {
    var chapters = Array.from(document.querySelectorAll('.chapter, .challenge'));
    if (chapters.length === 0) return;

    document.body.classList.add('chapter-paging');

    // Silence smooth scrolling so chapter switches are instant
    var originalScrollBehavior = document.documentElement.style.scrollBehavior;
    document.documentElement.style.scrollBehavior = 'auto';

    function findChapterForHash(hash) {
      var id = hash ? hash.slice(1) : '';
      if (!id) return chapters[0];

      var target = document.getElementById(id);
      if (!target) return chapters[0];

      if (target.classList.contains('chapter') || target.classList.contains('challenge')) return target;
      return target.closest('.chapter, .challenge') || chapters[0];
    }

    function updateToc(activeChapter, hash) {
      var activeId = hash ? hash.slice(1) : activeChapter.id;
      var tocLinks = document.querySelectorAll('.toc a[href^="#"]');

      tocLinks.forEach(function (link) {
        if (link.getAttribute('href') === '#' + activeId) {
          link.setAttribute('aria-current', 'true');
        } else {
          link.removeAttribute('aria-current');
        }
      });

      // Fallback: highlight chapter overview link if no subchapter matches
      var chapterLink = document.querySelector('.toc a[href="#' + activeChapter.id + '"]');
      if (chapterLink && !document.querySelector('.toc a[aria-current="true"]')) {
        chapterLink.setAttribute('aria-current', 'true');
      }

      // Open the parent <details> for the active link
      var currentLink = document.querySelector('.toc a[aria-current="true"]');
      if (currentLink) {
        var details = currentLink.closest('details');
        if (details) details.open = true;
      }
    }

    function showFromHash() {
      var hash = window.location.hash;

      // On first load with no hash, silently set to first chapter
      if (!hash) {
        hash = '#' + chapters[0].id;
        history.replaceState(null, '', hash);
      }

      var activeChapter = findChapterForHash(hash);

      chapters.forEach(function (chapter) {
        var isActive = chapter === activeChapter;
        chapter.classList.toggle('is-active', isActive);
        chapter.hidden = !isActive;
      });

      updateToc(activeChapter, hash);

      // Scroll to subchapter anchor or page top
      var target = document.getElementById(hash.slice(1));
      if (target && target !== activeChapter) {
        target.scrollIntoView({ behavior: 'auto', block: 'start' });
      } else {
        window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      }
    }

    window.addEventListener('hashchange', showFromHash);
    showFromHash();
  }

  // ====== Sidebar toggle (mobile) ======
  function setupSidebarToggle() {
    var toggle = document.getElementById('sidebar-toggle');
    var sidebar = document.getElementById('sidebar');
    if (!toggle || !sidebar) return;

    toggle.addEventListener('click', function () {
      sidebar.classList.toggle('open');
    });

    // Close sidebar when a TOC link is clicked on mobile
    var toc = document.getElementById('toc');
    if (toc) {
      toc.addEventListener('click', function (e) {
        var target = e.target;
        if (target.tagName === 'A' && target.getAttribute('href') && target.getAttribute('href').startsWith('#')) {
          if (window.innerWidth < 1025) {
            sidebar.classList.remove('open');
          }
        }
      });
    }
  }

  // ====== Keyboard navigation ======
  function setupKeyboardNav() {
    document.addEventListener('keydown', function (e) {
      // Only handle if focus is on body or content area
      var activeEl = document.activeElement;
      if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        var prev = document.querySelector('.chapter.is-active .chapter-nav .prev');
        if (prev && !prev.classList.contains('disabled')) {
          prev.click();
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        var next = document.querySelector('.chapter.is-active .chapter-nav .next');
        if (next && !next.classList.contains('disabled')) {
          next.click();
        }
      }
    });
  }

  function setupChallengeReviewForms() {
    var forms = Array.from(document.querySelectorAll('.challenge-review-form'));
    if (forms.length === 0) return;

    forms.forEach(function (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();

        var challengeId = form.getAttribute('data-challenge-id');
        var output = form.querySelector('.challenge-review-output');
        var button = form.querySelector('button[type="submit"]');
        var formData = new FormData(form);
        formData.append('challengeId', challengeId);

        if (output) {
          output.textContent = 'Reviewing your work...';
          output.classList.remove('is-error');
        }
        if (button) button.disabled = true;

        fetch('/api/review', {
          method: 'POST',
          body: formData,
        }).then(function (res) {
          if (!res.ok) {
            return res.text().then(function (text) {
              throw new Error(text || 'Review failed.');
            });
          }
          return res.json();
        }).then(function (data) {
          if (output) output.textContent = data.feedback || 'No feedback returned.';
        }).catch(function (err) {
          if (output) {
            output.textContent = 'Review failed: ' + err.message;
            output.classList.add('is-error');
          }
        }).finally(function () {
          if (button) button.disabled = false;
        });
      });
    });
  }

  // Start
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initWhenReady);
  } else {
    initWhenReady();
  }
})();
