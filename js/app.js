/**
 * SmartDesk — app.js
 * Interactive JS for landing page and dashboard.
 * Modules: ticket demo simulator, animated counters, smooth scroll, tab switching.
 */

'use strict';

/* ============================================================
   SMOOTH SCROLL
   ============================================================ */
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('a[href^="#"]').forEach(anchor => {
    anchor.addEventListener('click', function (e) {
      const target = document.querySelector(this.getAttribute('href'));
      if (target) {
        e.preventDefault();
        const offset = 72; // nav height
        const top = target.getBoundingClientRect().top + window.pageYOffset - offset;
        window.scrollTo({ top, behavior: 'smooth' });
      }
    });
  });
});

/* ============================================================
   INTERSECTION OBSERVER — FADE IN
   ============================================================ */
(function initFadeIn() {
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add('visible');
          // stagger siblings
          const siblings = entry.target.parentElement
            ? Array.from(entry.target.parentElement.querySelectorAll('.fade-in'))
            : [];
          const idx = siblings.indexOf(entry.target);
          if (idx > 0) {
            entry.target.style.transitionDelay = `${idx * 80}ms`;
          }
        }
      });
    },
    { threshold: 0.1, rootMargin: '0px 0px -40px 0px' }
  );

  document.querySelectorAll('.fade-in').forEach(el => observer.observe(el));
})();

/* ============================================================
   ANIMATED COUNTERS
   ============================================================ */
function animateValue(el, start, end, duration, suffix) {
  const range = end - start;
  const startTime = performance.now();

  function update(currentTime) {
    const elapsed = currentTime - startTime;
    const progress = Math.min(elapsed / duration, 1);
    // Ease out cubic
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = Math.floor(start + range * eased);
    el.textContent = current + (suffix || '');
    if (progress < 1) requestAnimationFrame(update);
  }

  requestAnimationFrame(update);
}

(function initCounters() {
  const counters = document.querySelectorAll('[data-target]');
  if (!counters.length) return;

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const el = entry.target;
          const target = parseInt(el.getAttribute('data-target'), 10);
          const suffix = el.getAttribute('data-suffix') || '%';
          animateValue(el, 0, target, 1600, suffix);
          observer.unobserve(el);
        }
      });
    },
    { threshold: 0.6 }
  );

  counters.forEach(el => observer.observe(el));
})();

/* ============================================================
   TICKET DEMO SIMULATOR
   Renders a live-updating "AI is classifying..." animation on
   any element with id="ticket-demo-target"
   ============================================================ */
const TicketSimulator = (function () {
  const demoTickets = [
    {
      text: 'My laptop screen keeps flickering after I updated the display driver yesterday.',
      category: 'Hardware / Display',
      priority: 'P3',
      team: 'Desktop Support',
      sentiment: 'Low',
      kb: 'Display Driver Rollback Procedure',
      confidence: 93
    },
    {
      text: 'Cannot connect to the corporate Wi-Fi from the meeting room on Floor 4.',
      category: 'Network / Wireless',
      priority: 'P2',
      team: 'NetOps',
      sentiment: 'Medium',
      kb: 'Wi-Fi Access Point Troubleshooting',
      confidence: 97
    },
    {
      text: 'I\'ve been locked out of my account for 2 hours and have a board presentation in 30 minutes!!!',
      category: 'Security / Account',
      priority: 'P1',
      team: 'Security',
      sentiment: 'HIGH RISK',
      kb: 'Emergency Account Unlock Procedure',
      confidence: 99
    },
    {
      text: 'Zoom crashes every time I try to share my screen. Happening for 3 days now.',
      category: 'Software / Video Conf',
      priority: 'P3',
      team: 'Desktop Support',
      sentiment: 'Medium',
      kb: 'Zoom Screen Share Crash Fix',
      confidence: 91
    }
  ];

  let currentIdx = 0;
  let running = false;

  function getTargetEl() {
    return document.getElementById('ticket-demo-target');
  }

  function renderProcessing(ticket) {
    const el = getTargetEl();
    if (!el) return;

    el.innerHTML = `
      <div style="font-family:'JetBrains Mono',monospace;font-size:0.78rem;line-height:1.9;padding:1rem;background:rgba(0,212,255,0.03);border:1px solid rgba(0,212,255,0.1);border-radius:8px;">
        <div style="color:#64748B;margin-bottom:0.5rem;">INPUT</div>
        <div style="color:#94A3B8;margin-bottom:1rem;">"${ticket.text}"</div>
        <div style="color:#64748B;">AI ANALYSIS</div>
        <div style="color:#94A3B8">
          <span class="typing-anim">classifying</span><span id="dots">.</span>
        </div>
      </div>`;

    let dotCount = 1;
    const dotEl = el.querySelector('#dots');
    const dotTimer = setInterval(() => {
      dotCount = (dotCount % 3) + 1;
      if (dotEl) dotEl.textContent = '.'.repeat(dotCount);
    }, 300);

    setTimeout(() => {
      clearInterval(dotTimer);
      renderResult(ticket);
    }, 1800);
  }

  function renderResult(ticket) {
    const el = getTargetEl();
    if (!el) return;

    const sentColor = ticket.sentiment === 'HIGH RISK' ? '#FF4757'
                    : ticket.sentiment === 'Medium' ? '#FFB300' : '#00E676';
    const priColor  = ticket.priority === 'P1' ? '#FF4757'
                    : ticket.priority === 'P2' ? '#FFB300' : '#00D4FF';

    el.innerHTML = `
      <div style="font-family:'JetBrains Mono',monospace;font-size:0.78rem;line-height:2;padding:1rem;background:rgba(0,212,255,0.03);border:1px solid rgba(0,212,255,0.1);border-radius:8px;">
        <div style="color:#64748B;margin-bottom:0.5rem;">INPUT</div>
        <div style="color:#94A3B8;margin-bottom:1rem;">"${ticket.text}"</div>
        <div style="color:#64748B;">CLASSIFICATION RESULT (${ticket.confidence}% confidence)</div>
        <div>Category: <span style="color:#00D4FF">${ticket.category}</span></div>
        <div>Priority: <span style="color:${priColor}">${ticket.priority}</span></div>
        <div>Team: <span style="color:#00E676">${ticket.team}</span></div>
        <div>Sentiment: <span style="color:${sentColor}">${ticket.sentiment}</span></div>
        <div>KB Match: <span style="color:#C084FC">${ticket.kb}</span></div>
        <div style="margin-top:0.5rem;color:#00E676;">&#10003; Processed in 1.${Math.floor(Math.random()*9+1)}s</div>
      </div>`;
  }

  function run() {
    if (!getTargetEl()) return;
    if (running) return;
    running = true;

    function cycle() {
      renderProcessing(demoTickets[currentIdx]);
      currentIdx = (currentIdx + 1) % demoTickets.length;
      setTimeout(() => {
        if (running) cycle();
      }, 5000);
    }
    cycle();
  }

  function stop() { running = false; }

  return { run, stop };
})();

// Auto-start simulator if demo target exists
document.addEventListener('DOMContentLoaded', () => {
  if (document.getElementById('ticket-demo-target')) {
    TicketSimulator.run();
  }
});

/* ============================================================
   TAB SWITCHER
   Usage: add data-tab-group="groupname" to a container,
   data-tab="tabname" to tab buttons,
   data-tab-content="tabname" to content panels.
   ============================================================ */
(function initTabs() {
  document.querySelectorAll('[data-tab-group]').forEach(group => {
    const tabs = group.querySelectorAll('[data-tab]');
    const panels = group.querySelectorAll('[data-tab-content]');

    function activate(tabName) {
      tabs.forEach(t => {
        t.classList.toggle('active', t.dataset.tab === tabName);
      });
      panels.forEach(p => {
        const isActive = p.dataset.tabContent === tabName;
        p.style.display = isActive ? 'block' : 'none';
        if (isActive) {
          p.style.opacity = '0';
          requestAnimationFrame(() => {
            p.style.transition = 'opacity 0.3s ease';
            p.style.opacity = '1';
          });
        }
      });
    }

    // Init: activate first tab
    if (tabs.length > 0) {
      activate(tabs[0].dataset.tab);
    }

    tabs.forEach(tab => {
      tab.addEventListener('click', () => activate(tab.dataset.tab));
    });
  });
})();

/* ============================================================
   NAV SCROLL STATE
   ============================================================ */
(function initNavScroll() {
  const nav = document.querySelector('nav');
  if (!nav) return;

  function updateNav() {
    if (window.scrollY > 20) {
      nav.style.boxShadow = '0 2px 40px rgba(0,0,0,0.4)';
    } else {
      nav.style.boxShadow = 'none';
    }
  }

  window.addEventListener('scroll', updateNav, { passive: true });
  updateNav();
})();

/* ============================================================
   ACTIVE NAV LINK (scroll spy)
   ============================================================ */
(function initScrollSpy() {
  const sections = document.querySelectorAll('section[id], div[id]');
  const navLinks = document.querySelectorAll('.nav-links a[href^="#"]');
  if (!sections.length || !navLinks.length) return;

  const observer = new IntersectionObserver(
    entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          navLinks.forEach(link => {
            link.style.color = link.getAttribute('href') === '#' + entry.target.id
              ? 'var(--blue, #00D4FF)'
              : '';
          });
        }
      });
    },
    { threshold: 0.4 }
  );

  sections.forEach(s => observer.observe(s));
})();

/* ============================================================
   TICKET LIST FILTER (dashboard)
   ============================================================ */
(function initTicketFilter() {
  const filterTabs = document.querySelectorAll('.filter-tab');
  if (!filterTabs.length) return;

  filterTabs.forEach(tab => {
    tab.addEventListener('click', function () {
      filterTabs.forEach(t => t.classList.remove('active'));
      this.classList.add('active');

      const filter = this.textContent.trim().toLowerCase();
      const items = document.querySelectorAll('.ticket-item');

      items.forEach(item => {
        if (filter === 'all') {
          item.style.display = '';
          return;
        }
        const priorityEl = item.querySelector('.pri-badge');
        const sentimentEl = item.querySelector('.sentiment-badge');
        const assigneeText = item.textContent.toLowerCase();

        let show = false;
        if (filter === 'p1/p2' && priorityEl) {
          show = priorityEl.textContent.includes('P1') || priorityEl.textContent.includes('P2');
        } else if (filter === 'at risk' && sentimentEl) {
          show = sentimentEl.classList.contains('sent-high') || sentimentEl.classList.contains('sent-med');
        } else if (filter === 'unassigned') {
          show = assigneeText.includes('unassigned');
        }
        item.style.display = show ? '' : 'none';
      });
    });
  });
})();

/* ============================================================
   SEARCH BAR (dashboard live filter)
   ============================================================ */
(function initSearch() {
  const searchInput = document.querySelector('.search-input');
  if (!searchInput) return;

  searchInput.addEventListener('input', function () {
    const query = this.value.toLowerCase().trim();
    const items = document.querySelectorAll('.ticket-item');

    items.forEach(item => {
      const text = item.textContent.toLowerCase();
      item.style.display = (query === '' || text.includes(query)) ? '' : 'none';
    });
  });
})();

/* ============================================================
   COPY-TO-CLIPBOARD for code blocks
   ============================================================ */
(function initCodeCopy() {
  document.querySelectorAll('pre code').forEach(block => {
    const btn = document.createElement('button');
    btn.textContent = 'Copy';
    btn.style.cssText = 'position:absolute;top:8px;right:8px;padding:3px 10px;background:rgba(0,212,255,0.1);border:1px solid rgba(0,212,255,0.2);color:#00D4FF;border-radius:5px;font-size:0.7rem;cursor:pointer;font-family:Inter,sans-serif;';
    const wrapper = block.parentElement;
    if (wrapper && wrapper.tagName === 'PRE') {
      wrapper.style.position = 'relative';
      wrapper.appendChild(btn);
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(block.textContent).then(() => {
          btn.textContent = 'Copied!';
          btn.style.color = '#00E676';
          setTimeout(() => { btn.textContent = 'Copy'; btn.style.color = '#00D4FF'; }, 1500);
        });
      });
    }
  });
})();

/* ============================================================
   TOOLTIP
   Usage: add data-tooltip="text" to any element
   ============================================================ */
(function initTooltips() {
  const tip = document.createElement('div');
  tip.style.cssText = 'position:fixed;pointer-events:none;background:#1a2744;border:1px solid #1E2D4A;color:#94A3B8;font-size:0.72rem;padding:5px 10px;border-radius:6px;z-index:9999;opacity:0;transition:opacity 0.15s;white-space:nowrap;';
  document.body.appendChild(tip);

  document.querySelectorAll('[data-tooltip]').forEach(el => {
    el.addEventListener('mouseenter', function (e) {
      tip.textContent = this.dataset.tooltip;
      tip.style.opacity = '1';
    });
    el.addEventListener('mousemove', function (e) {
      tip.style.left = (e.clientX + 12) + 'px';
      tip.style.top  = (e.clientY - 28) + 'px';
    });
    el.addEventListener('mouseleave', () => { tip.style.opacity = '0'; });
  });
})();
