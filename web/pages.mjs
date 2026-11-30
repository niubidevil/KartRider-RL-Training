const sections = [...document.querySelectorAll('[data-page]')];
const routes = new Set(sections.flatMap(section => section.dataset.page.split(' ')));
export let page = 'overview';

export function initializePages() {
  function show() {
    const hash = location.hash.slice(1);
    const parent = document.getElementById(hash)?.closest('[data-page]');
    page = routes.has(hash) ? hash : parent?.dataset.page.split(' ')[0] ?? 'overview';
    document.documentElement.dataset.page = page;
    for (const section of sections) section.hidden = !section.dataset.page.split(' ').includes(page);
    for (const link of document.querySelectorAll('[data-nav], .subnav a')) {
      const active = link.dataset.nav ? link.dataset.nav === page.split('-')[0] : link.hash === '#' + page;
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    dispatchEvent(new CustomEvent('ppkdc-page', { detail: page }));
    if (hash !== page && routes.has(page) && parent) requestAnimationFrame(() => {
      document.getElementById(hash)?.scrollIntoView({ block: 'start' });
    });
    else scrollTo(0, 0);
  }
  addEventListener('hashchange', show);
  show();
}
