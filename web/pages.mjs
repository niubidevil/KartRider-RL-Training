const sections = [...document.querySelectorAll('[data-page]')];
const routes = new Set(sections.flatMap(section => section.dataset.page.split(' ')));
export let page = 'overview';

export function initializePages() {
  const menu = document.getElementById('menu-toggle');
  const bar = menu.closest('header');
  function setMenu(open) {
    menu.setAttribute('aria-expanded', String(open));
    bar.toggleAttribute('data-menu-open', open);
  }
  menu.onclick = () => setMenu(!bar.hasAttribute('data-menu-open'));
  bar.addEventListener('keydown', event => {
    if (event.key === 'Escape' && bar.hasAttribute('data-menu-open')) { setMenu(false); menu.focus(); }
  });
  bar.querySelector('nav').addEventListener('click', event => {
    if (event.target.closest('a') && bar.hasAttribute('data-menu-open')) { setMenu(false); menu.focus(); }
  });
  function show() {
    setMenu(false);
    const hash = location.hash.slice(1);
    const parent = document.getElementById(hash)?.closest('[data-page]');
    const options = parent?.dataset.page.split(' ');
    page = routes.has(hash) ? hash : options?.includes(page) ? page : options?.[0] ?? 'overview';
    document.documentElement.dataset.page = page;
    for (const section of sections) section.hidden = !section.dataset.page.split(' ').includes(page);
    for (const link of document.querySelectorAll('[data-nav], .subnav a')) {
      const active = link.dataset.nav ? link.dataset.nav === page.split('-')[0] :
        link.dataset.routes ? link.dataset.routes.split(' ').includes(page) : link.hash === '#' + page;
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
