/*
 * Page views and the links and buttons used, sent to leader0.com's /e as its own src/track.ts does: no
 * cookie, no visitor id, no address. `?analytics=off` stops it in this browser.
 */
const choice = new URLSearchParams(location.search).get('analytics');
if (choice) localStorage.setItem('analytics', choice);

const counted =
  location.hostname === 'aperiodic-io.github.io' &&
  !navigator.webdriver &&
  !('globalPrivacyControl' in navigator && navigator.globalPrivacyControl) &&
  localStorage.getItem('analytics') !== 'off';

const send = (event: string, target: string) =>
  navigator.sendBeacon(
    'https://leader0.com/e',
    JSON.stringify({ event, path: location.pathname, at: 'docs', target }),
  );

const onClick = ({ target }: MouseEvent) => {
  if (!(target instanceof Element)) return;
  const element = target.closest('a[href], button');
  if (element instanceof HTMLAnchorElement)
    send('link.click', `${element.host}${element.pathname}`);
  else if (element instanceof HTMLButtonElement)
    send('button.click', element.title || element.innerText.trim());
};

if (counted) {
  send('page.view', URL.parse(document.referrer)?.host ?? '');
  document.addEventListener('click', onClick, { capture: true });
}
