// Safety checks for the Red Tail Crossing Resource Guide.
//
// Runs on every push and pull request (.github/workflows/checks.yml), and
// locally with:  npm install --no-save playwright@1.56.1 && node tests/check.cjs
//
// Part 1 reads the files and fails if a change weakens the browser security
// rules (Content Security Policy) or adds code patterns those rules forbid.
// Part 2 opens the site in a real browser, feeds it a deliberately hostile
// sheet (tests/fixtures/hostile.csv) and the real listings, and fails if any
// sheet text can run code, any link uses an unsafe kind of address, or the
// privacy rules stop holding.

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const failures = [];
let passes = 0;

function check(label, ok, detail = '') {
  if (ok) {
    passes += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`);
  }
}

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

// ── Part 1: static checks ──────────────────────────────────────────────────
function staticChecks() {
  console.log('Static checks');
  const html = read('index.html');
  const scripts = ['app.js', 'analytics.js', 'sw.js'].map(file => [file, read(file)]);

  const cspMatch = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  check('index.html has a Content Security Policy', Boolean(cspMatch));
  const csp = cspMatch ? cspMatch[1] : '';
  const directives = Object.fromEntries(csp.split(';').map(part => part.trim().split(/\s+/)).filter(p => p[0]).map(([name, ...values]) => [name, values]));

  check("CSP default-src is 'none'", String(directives['default-src']) === "'none'", `default-src: ${directives['default-src']}`);
  check("CSP object-src is 'none'", String(directives['object-src']) === "'none'");
  check("CSP base-uri is 'none'", String(directives['base-uri']) === "'none'");
  check("CSP form-action is 'none'", String(directives['form-action']) === "'none'");
  check('CSP never allows unsafe-inline or unsafe-eval', !/unsafe-inline|unsafe-eval|unsafe-hashes|\*\s*;|'strict-dynamic'/.test(csp), csp);

  const allowedScriptSources = ["'self'", 'https://www.googletagmanager.com'];
  const scriptSources = directives['script-src'] || [];
  check('CSP script-src lists only this site and the analytics loader',
    scriptSources.length > 0 && scriptSources.every(source => allowedScriptSources.includes(source)),
    `script-src: ${scriptSources.join(' ')}`);
  check("CSP style-src is only 'self'", String(directives['style-src']) === "'self'");

  const allowedConnect = ["'self'", 'https://docs.google.com', 'https://*.googleusercontent.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com'];
  const connect = directives['connect-src'] || [];
  check('CSP connect-src reaches only the sheet and analytics', connect.every(source => allowedConnect.includes(source)), `connect-src: ${connect.join(' ')}`);

  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(([, attrs, body]) => !/\bsrc=/.test(attrs) || body.trim());
  check('index.html has no inline scripts', inlineScripts.length === 0);
  check('index.html has no inline event handlers (onclick= and similar)', !/\son[a-z]+\s*=/i.test(html.replace(/<!--[\s\S]*?-->/g, '')));
  check('index.html has no inline style attributes', !/\sstyle\s*=/i.test(html));
  check('index.html has no javascript: links', !/javascript:/i.test(html));

  const externalScripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map(m => m[1]).filter(src => /^https?:/i.test(src));
  check('only the analytics loader is loaded from another site',
    externalScripts.every(src => src.startsWith('https://www.googletagmanager.com/gtag/js')), externalScripts.join(', '));

  const localRefs = [...html.matchAll(/(?:src|href)="([^"#:]+?)(?:\?v=\d+)?"/g)].map(m => m[1]).filter(ref => !ref.startsWith('/') && ref.includes('.'));
  const missing = localRefs.filter(ref => !fs.existsSync(path.join(ROOT, ref)));
  check('every file index.html refers to exists', missing.length === 0, missing.join(', '));

  scripts.forEach(([file, source]) => {
    check(`${file} has no eval, new Function, or document.write`, !/\beval\s*\(|new\s+Function\s*\(|document\.write\s*\(/.test(source));
    check(`${file} sets no timers from strings`, !/set(?:Timeout|Interval)\s*\(\s*['"`]/.test(source));
  });

  const app = read('app.js');
  check('website links are limited to http and https', /function normalizeWebsiteUrl[\s\S]*?\^https\?:\\\/\\\//.test(app));
  check('analytics reports to the Red Tail property only',
    html.includes('gtag/js?id=G-S3BPY8ZED8') && /gtag\('config', 'G-S3BPY8ZED8'/.test(read('analytics.js')) && !/G-FT2K5G6SYR/.test(html + read('analytics.js')));
  // A filter tap must record the English label: the first span of a tile
  // is the icon (an inline SVG with no text), so reading it sent an empty
  // filter_name that landed in GA4 as (not set).
  check('filter tiles stamp the English label for analytics',
    app.includes('data-filter-label="${escapeAttr(CAT_LABELS.en[cat] || cat)}"'));
  check('filter_select reads the English label, never the tile icon',
    read('analytics.js').includes("getAttribute('data-filter-label')") && !read('analytics.js').includes("querySelector('span:first-child')"));
  check('report emails go to help@communitycorp.org', /const REPORT_EMAIL = 'help@communitycorp\.org';/.test(app));
}

// The one tab and GA4 page title, whatever the view.
const SITE_TITLE = 'Red Tail Crossing Resource Guide · Community Corp Santa Monica';

// ── Part 2: browser checks ────────────────────────────────────────────────
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml', webmanifest: 'application/manifest+json', csv: 'text/csv' };

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let file = decodeURIComponent(url.pathname.replace(/^\/CCSM-RedTail\/?/, ''));
    if (!file) file = 'index.html';
    const full = path.join(ROOT, file);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(full).slice(1)] || 'application/octet-stream' });
    res.end(fs.readFileSync(full));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function browserChecks() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (error) {
    check('Playwright is installed (npm install --no-save playwright@1.56.1)', false);
    return;
  }

  const server = await startServer();
  const base = `http://localhost:${server.address().port}/CCSM-RedTail/`;
  const launchOptions = {};
  if (process.env.CHROMIUM_PATH) launchOptions.executablePath = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch(launchOptions);

  async function openWith(csvFile, query = '') {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const csv = fs.readFileSync(path.join(ROOT, csvFile), 'utf8');
    await context.route(/docs\.google\.com/, route => route.fulfill({ body: csv, contentType: 'text/csv', headers: { 'access-control-allow-origin': '*' } }));
    await context.route(/googletagmanager\.com|google-analytics\.com/, route => route.fulfill({ body: '', contentType: 'text/javascript' }));
    await context.route(/weather\.com/, route => route.fulfill({ body: '<title>weather</title>', contentType: 'text/html' }));
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', error => problems.push(`page error: ${error.message}`));
    page.on('console', message => {
      if (message.type() === 'error' || /Content Security Policy/i.test(message.text())) problems.push(message.text());
    });
    page.on('dialog', dialog => { problems.push(`dialog opened: ${dialog.message()}`); dialog.dismiss(); });
    await page.goto(base + query);
    await page.waitForSelector('.card, .empty', { timeout: 15000 });
    return { context, page, problems };
  }

  // Hostile sheet: every field tries to run code or smuggle in a bad link.
  console.log('Browser checks: hostile sheet');
  {
    const { context, page, problems } = await openWith('tests/fixtures/hostile.csv');
    const cards = await page.locator('.card').count();
    check('hostile rows still show as plain listings (repeated header row skipped)', cards === 6, `cards: ${cards}`);

    // Hover and click over every card to trigger any handler that slipped in.
    for (const card of await page.locator('.card').all()) {
      await card.hover().catch(() => {});
    }
    await page.fill('#search', '<script>window.__pwned="search"</script>');
    await page.waitForTimeout(200);
    await page.fill('#search', 'amp');
    await page.waitForTimeout(200);
    await page.fill('#search', '');
    await page.waitForTimeout(200);

    check('no sheet text ran as code', await page.evaluate(() => window.__pwned === undefined), String(await page.evaluate(() => window.__pwned)));
    const injected = await page.evaluate(() => Array.from(document.querySelectorAll('#grid *'))
      .filter(el => Array.from(el.attributes).some(attr => /^on/i.test(attr.name)) || ['SCRIPT', 'IMG', 'IFRAME', 'OBJECT', 'EMBED'].includes(el.tagName))
      .map(el => el.outerHTML.slice(0, 80)));
    check('no injected elements or event handlers in the listings', injected.length === 0, injected.join(' | '));

    const hrefs = await page.evaluate(() => Array.from(document.querySelectorAll('#grid a[href]')).map(a => a.getAttribute('href')));
    const unsafe = hrefs.filter(href => !/^(https:\/\/|tel:\+?\d+$|mailto:)/i.test(href));
    check('every link is https, tel or mailto', unsafe.length === 0, unsafe.join(' | '));
    check('javascript:, data: and vbscript: websites are dropped', !hrefs.some(href => /javascript:|data:|vbscript:/i.test(href)));
    check('phone links contain only digits', hrefs.filter(href => href.startsWith('tel:')).every(href => /^tel:\+?\d+$/.test(href)));
    const openers = await page.evaluate(() => Array.from(document.querySelectorAll('a[target="_blank"]')).filter(a => !/noopener/.test(a.rel)).length);
    check('links that open a new tab use rel=noopener', openers === 0);

    // Quick exit and the safety note on the domestic violence view.
    await page.click('[data-category="Domestic Violence"]');
    await page.waitForTimeout(200);
    check('Quick exit shows on the domestic violence view', await page.locator('#quick-exit').isVisible());
    check('Browsing safely note shows on the domestic violence view', await page.locator('#safety-tip').isVisible());
    await page.click('[data-category="Food"]');
    await page.waitForTimeout(200);
    check('Quick exit and the note hide elsewhere',
      !(await page.locator('#quick-exit').isVisible()) && !(await page.locator('#safety-tip').isVisible()));
    await page.click('[data-category="Domestic Violence"]');
    await page.waitForTimeout(200);
    await Promise.all([page.waitForURL(/weather\.com/, { timeout: 5000 }).catch(() => {}), page.click('#quick-exit')]);
    check('Quick exit leaves for a neutral site', /weather\.com/.test(page.url()), page.url());

    check('no errors or security-policy violations (hostile sheet)', problems.length === 0, problems.join(' | '));
    await context.close();
  }

  // Privacy: what reaches Google Analytics.
  console.log('Browser checks: privacy');
  {
    const { context, page, problems } = await openWith('tests/fixtures/hostile.csv', '?share=Safe%20House&q=secret');
    const config = await page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry)).find(entry => entry[0] === 'config'));
    const settings = (config && config[2]) || {};
    check('a shared link never sends the resource name', /share=%28withheld%29/.test(settings.page_location || '') && !/Safe/.test(JSON.stringify(settings)), JSON.stringify(settings));
    check('an old ?q= link never sends the search', !/secret/.test(JSON.stringify(settings)));
    check('Google signals and ad personalization stay off', settings.allow_google_signals === false && settings.allow_ad_personalization_signals === false);
    check('a shared link keeps the fixed page title', settings.page_title === SITE_TITLE && (await page.title()) === SITE_TITLE, `${settings.page_title} / ${await page.title()}`);
    await context.close();

    const second = await openWith('tests/fixtures/hostile.csv');
    const searches = async term => {
      await second.page.fill('#search', term);
      await second.page.waitForTimeout(1700);
      return second.page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry))
        .filter(entry => entry[0] === 'event' && entry[1] === 'resource_search').map(entry => entry[2].search_term));
    };
    for (const term of ['domestic violence', 'deportation', 'my number is 310 555 1212', 'me@example.com']) {
      const sent = await searches(term);
      check(`sensitive search is withheld: "${term}"`, sent[sent.length - 1] === '(withheld)', `sent: ${sent[sent.length - 1]}`);
    }
    const sent = await searches('groceries');
    check('an ordinary search is still counted', sent[sent.length - 1] === 'groceries');
    await searches('zzqxv nothing');
    const empty = await second.page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry))
      .filter(entry => entry[0] === 'event' && entry[1] === 'search_no_results').map(entry => entry[2].search_term));
    check('a search that finds nothing is reported as such', empty[empty.length - 1] === 'zzqxv nothing', `sent: ${empty.join(', ')}`);
    await searches('asylum zzqxv');
    const emptySensitive = await second.page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry))
      .filter(entry => entry[0] === 'event' && entry[1] === 'search_no_results').map(entry => entry[2].search_term));
    check('a sensitive search that finds nothing is still withheld', emptySensitive[emptySensitive.length - 1] === '(withheld)');

    await second.page.fill('#search', '');
    await second.page.click('[data-category="Domestic Violence"]');
    await second.page.waitForTimeout(200);
    await second.page.evaluate(() => document.querySelector('.card .btn-web')?.addEventListener('click', event => event.preventDefault()));
    await second.page.click('.card .btn-web');
    const click = await second.page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry)).filter(entry => entry[1] === 'resource_click').pop());
    check('a click on a domestic violence listing is counted by category only, with no name or link',
      Boolean(click) && click[2].resource_name === '(withheld)' && click[2].link_url === '(withheld)' && click[2].resource_category === 'Domestic Violence', JSON.stringify(click && click[2]));
    check('no errors (privacy checks)', problems.length === 0 && second.problems.length === 0, [...problems, ...second.problems].join(' | '));
    await second.context.close();
  }

  // Real listings: the everyday features still work.
  console.log('Browser checks: real listings');
  {
    const { context, page, problems } = await openWith('data/resources-bilingual-2026-10.csv');
    check('the directory loads', (await page.locator('.card').count()) > 0);
    const mapLinks = await page.evaluate(() => Array.from(document.querySelectorAll('.card-map-link')).map(el => el.getAttribute('href')));
    check('street addresses link to Google Maps', mapLinks.length > 0 && mapLinks.every(href => href.startsWith('https://www.google.com/maps/search/?api=1&query=')), mapLinks.join(' | '));
    const mapText = await page.evaluate(() => Array.from(document.querySelectorAll('.card-map-link')).map(el => el.textContent));
    check('"Online" and county-wide notes do not get a map link', !mapText.some(text => /^Online$|phone only/.test(text)), mapText.join(' | '));
    await page.fill('#search', 'groceries');
    await page.waitForTimeout(200);
    check('food searches start with the Pantry Locator', /Pantry Locator/.test(await page.locator('.card-name').first().innerText()));
    await page.fill('#search', '');
    await page.click('#btn-es');
    await page.waitForTimeout(200);
    check('Spanish view shows Spanish hours', /lun–vie/.test(await page.locator('#grid').innerText()));
    await page.click('#btn-text-size');
    check('A+ makes the text larger', await page.evaluate(() => document.documentElement.classList.contains('text-large')));
    check('A+ never makes the page scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    await page.click('#btn-text-size');
    // A Share menu near the top of the screen must open downward, fully visible.
    await page.click('[data-category="Food"]');
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const button = document.querySelector('[data-share-menu="category"]');
      const header = document.querySelector('header');
      window.scrollBy(0, button.getBoundingClientRect().top - Math.max(0, header.getBoundingClientRect().bottom) - 10);
    });
    await page.click('[data-share-menu="category"]');
    const menuBox = await page.evaluate(() => {
      const box = document.querySelector('.share-menu.show').getBoundingClientRect();
      const header = document.querySelector('header').getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, right: box.right, limit: Math.max(0, header.bottom), width: document.documentElement.clientWidth, height: innerHeight };
    });
    check('a Share menu near the top of the screen stays fully visible',
      menuBox.top >= menuBox.limit && menuBox.bottom <= menuBox.height && menuBox.right <= menuBox.width, JSON.stringify(menuBox));
    await page.keyboard.press('Escape');
    await page.click('[data-category="Food"]'); // tapping the selected tile clears the filter
    await page.waitForTimeout(200);
    await page.evaluate(() => { window.print = () => { window.__printed = true; }; });
    await page.click('[data-category="Food"]');
    await page.click('[data-share-menu="category"]');
    await page.click('[data-action="print-category"]');
    await page.waitForFunction(() => window.__printed, null, { timeout: 5000 }).catch(() => {});
    check('Print or save as PDF builds the printout', (await page.locator('#print-sheet .ps-item').count()) > 0);

    // Every resource link sends a name, category, click type and link, in
    // either language, and the page title never changes.
    await page.evaluate(() => {
      for (const type of ['click', 'auxclick']) {
        document.addEventListener(type, event => { if (event.target.closest('a[href]')) event.preventDefault(); });
      }
      window.print = () => {};
    });
    const lastClick = () => page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry))
      .filter(entry => entry[0] === 'event' && entry[1] === 'resource_click').map(entry => entry[2]).pop());
    const complete = params => Boolean(params) && ['resource_name', 'resource_category', 'click_type', 'link_url']
      .every(key => typeof params[key] === 'string' && params[key] && params[key] !== 'unknown');
    const expectedNames = {};
    for (const l of ['en', 'es']) {
      await page.click(`#btn-${l}`);
      await page.fill('#search', 'groceries');
      await page.waitForTimeout(200);
      const card = page.locator('.card').first();
      const expected = await card.getAttribute('data-track-name');
      expectedNames[l] = expected;
      for (const [selector, type] of [['.btn-call', 'call'], ['.btn-web', 'website'], ['.btn-report', 'report']]) {
        await card.locator(selector).click();
        const params = await lastClick();
        check(`a ${type} click sends every parameter (${l})`, complete(params) && params.click_type === type && params.resource_name === expected, JSON.stringify(params));
      }
      await card.locator('.btn-share').click();
      await card.locator('a.share-option').click();
      const shared = await lastClick();
      check(`a share-by-email click is told apart from contacting the listing (${l})`, complete(shared) && shared.click_type === 'share_email', JSON.stringify(shared));
      await page.locator('#footer-contact a').click();
      const footer = await lastClick();
      check(`the Resident Services email is counted (${l})`, complete(footer) && footer.resource_name === 'CCSM Resident Services' && footer.click_type === 'email', JSON.stringify(footer));
      await page.locator('.card .btn-web').first().click({ button: 'middle' });
      const middle = await lastClick();
      check(`a middle-click (new tab) is counted (${l})`, complete(middle) && middle.click_type === 'website', JSON.stringify(middle));
      await page.click('[data-category="Food"]');
      await page.fill('#search', '');
      await page.waitForTimeout(200);
      check(`the page title stays fixed after filter, search and language changes (${l})`, (await page.title()) === SITE_TITLE, await page.title());
    }
    check('English and Spanish clicks on a listing report the same name',
      Boolean(expectedNames.en) && expectedNames.es === expectedNames.en, JSON.stringify(expectedNames));
    // A link added later with no name is not a named resource and should not
    // create a resource_click event.
    await page.evaluate(() => {
      const card = document.querySelector('.card');
      card.removeAttribute('data-track-name');
      card.querySelector('.card-name').textContent = '';
      const link = document.createElement('a');
      link.href = 'https://example.org/added-later';
      link.className = 'added-later';
      link.textContent = 'Added later';
      card.querySelector('.card-actions').appendChild(link);
    });
    const unnamedClicksBefore = await page.evaluate(() => (window.dataLayer || [])
      .map(entry => Array.from(entry))
      .filter(entry => entry[0] === 'event' && entry[1] === 'resource_click').length);
    await page.click('.added-later');
    const unnamedClicksAfter = await page.evaluate(() => (window.dataLayer || [])
      .map(entry => Array.from(entry))
      .filter(entry => entry[0] === 'event' && entry[1] === 'resource_click').length);
    check('a link with no name is not reported', unnamedClicksAfter === unnamedClicksBefore,
      JSON.stringify({ before: unnamedClicksBefore, after: unnamedClicksAfter }));
    check('no errors (real listings)', problems.length === 0, problems.join(' | '));
    await context.close();
  }

  // Short share links: a readable key opens the resource, old full-name
  // links still work, and the copied link is the short form.
  console.log('Browser checks: short share links');
  {
    const short = await openWith('tests/fixtures/hostile.csv', '?share=safe-house');
    check('a short ?share= key opens the shared resource', (await short.page.locator('.share-hero').count()) === 1 && /Confidential shelter/.test(await short.page.locator('.card').first().innerText()));
    check('short share link raises no errors', short.problems.length === 0, short.problems.join(' | '));
    await short.context.close();

    const upper = await openWith('tests/fixtures/hostile.csv', '?share=Safe-House');
    check('a short key is not case sensitive', (await upper.page.locator('.share-hero').count()) === 1);
    await upper.context.close();

    const legacy = await openWith('tests/fixtures/hostile.csv', '?share=Safe%20House');
    check('an old full-name ?share= link still opens the resource', (await legacy.page.locator('.share-hero').count()) === 1 && /Confidential shelter/.test(await legacy.page.locator('.card').first().innerText()));
    await legacy.context.close();

    const missing = await openWith('tests/fixtures/hostile.csv', '?share=missing-resource');
    check('an unknown short key shows the helpful fallback', (await missing.page.locator('.share-hero').count()) === 0 && (await missing.page.locator('.empty').count()) === 1);
    await missing.context.close();

    const keys = await (async () => {
      const { context, page } = await openWith('data/resources-bilingual-2026-10.csv');
      const found = await page.evaluate(() => resources.map(resource => getShareKey(resource)));
      await context.close();
      return found;
    })();
    check('every share key is short, lowercase and URL safe', keys.length > 0 && keys.every(key => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(key) && key.length <= 40), keys.join(', '));
    check('share keys are unique', new Set(keys).size === keys.length, keys.join(', '));
  }

  // A "slug" column in the sheet picks the share key, unsafe or duplicate
  // keys fall back to the automatic one, and old keys keep working.
  console.log('Browser checks: sheet slug column');
  {
    const { context, page, problems } = await openWith('tests/fixtures/slugs.csv');
    const keys = await page.evaluate(() => resources.map(resource => getShareKey(resource)));
    check('a sheet slug becomes the share key', keys[0] === 'mode', keys.join(', '));
    check('the first listing to claim a sheet slug keeps it', keys[1] === 'pantry', keys.join(', '));
    check('a duplicate sheet slug falls back to the automatic key', keys[2] === 'example-pantry-two', keys.join(', '));
    check('an unsafe sheet slug falls back to the automatic key', keys[3] === 'example-clinic', keys.join(', '));
    check('a blank sheet slug uses the automatic key', keys[4] === 'example-library', keys.join(', '));
    check('no errors (sheet slug column)', problems.length === 0, problems.join(' | '));
    await context.close();

    const viaSlug = await openWith('tests/fixtures/slugs.csv', '?share=mode');
    check('a sheet slug link opens the resource', (await viaSlug.page.locator('.share-hero').count()) === 1 && /Rides for seniors/.test(await viaSlug.page.locator('.card').first().innerText()));
    await viaSlug.context.close();

    const viaAuto = await openWith('tests/fixtures/slugs.csv', '?share=mode-senior-disability');
    check('the automatic key from before still opens a listing that now has a sheet slug', (await viaAuto.page.locator('.share-hero').count()) === 1);
    await viaAuto.context.close();
  }

  // Resource tracking: every click and share carries the resource key, but
  // domestic violence listings (by category or by DV in the name) are
  // counted with the name, key and link withheld.
  console.log('Browser checks: resource tracking');
  {
    const { context, page, problems } = await openWith('tests/fixtures/tracking.csv');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin });
    const events = name => page.evaluate(wanted => (window.dataLayer || []).map(entry => Array.from(entry)).filter(entry => entry[0] === 'event' && entry[1] === wanted).map(entry => entry[2]), name);
    await page.evaluate(() => document.querySelectorAll('.card a').forEach(link => link.addEventListener('click', event => event.preventDefault())));

    await page.locator('.card', { hasText: 'Example Food Pantry' }).locator('.btn-web').click();
    await page.locator('.card', { hasText: 'Example Shelter' }).locator('.btn-web').click();
    await page.locator('.card', { hasText: 'Walk-In Clinic' }).locator('.btn-web').click();
    const clicks = await events('resource_click');
    check('a normal listing click sends its name, key and link', clicks[0] && clicks[0].resource_name === 'Example Food Pantry' && clicks[0].resource_key === 'example-food-pantry' && clicks[0].link_url === 'https://example.org/pantry', JSON.stringify(clicks[0]));
    check('a domestic violence category click withholds name, key and link', clicks[1] && clicks[1].resource_name === '(withheld)' && clicks[1].resource_key === '(withheld)' && clicks[1].link_url === '(withheld)' && clicks[1].resource_category === 'Domestic Violence', JSON.stringify(clicks[1]));
    check('a listing with DV in its name is withheld even under another category', clicks[2] && clicks[2].resource_name === '(withheld)' && clicks[2].resource_key === '(withheld)' && clicks[2].link_url === '(withheld)' && clicks[2].resource_category === 'Legal', JSON.stringify(clicks[2]));

    for (const [label, text] of [['a normal listing', 'Example Food Pantry'], ['a domestic violence listing', 'Example Shelter']]) {
      const card = page.locator('.card', { hasText: text });
      await card.locator('.btn-share').click();
      await card.locator('button[data-copy-index]').click();
      await page.waitForTimeout(150);
    }
    const shares = await events('resource_share');
    check('copying a link is counted with the resource key', shares[0] && shares[0].resource_key === 'example-food-pantry' && shares[0].share_method === 'copy_link', JSON.stringify(shares[0]));
    check('copying a domestic violence link is counted with name and key withheld', shares[1] && shares[1].resource_name === '(withheld)' && shares[1].resource_key === '(withheld)', JSON.stringify(shares[1]));
    check('no errors (resource tracking)', problems.length === 0, problems.join(' | '));
    await context.close();

    const opened = await openWith('tests/fixtures/tracking.csv', '?share=example-food-pantry');
    const openEvents = await opened.page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry)).filter(entry => entry[0] === 'event' && entry[1] === 'shared_link_open').map(entry => entry[2]));
    check('opening a shared link is counted once with its key', openEvents.length === 1 && openEvents[0].resource_key === 'example-food-pantry', JSON.stringify(openEvents));
    await opened.context.close();

    const openedPrivate = await openWith('tests/fixtures/tracking.csv', '?share=example-shelter');
    const privateEvents = await openedPrivate.page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry)).filter(entry => entry[0] === 'event' && entry[1] === 'shared_link_open').map(entry => entry[2]));
    check('opening a shared domestic violence link withholds the name and key', privateEvents.length === 1 && privateEvents[0].resource_name === '(withheld)' && privateEvents[0].resource_key === '(withheld)', JSON.stringify(privateEvents));
    await openedPrivate.context.close();
  }

  // A private slug must not reach Google through the page location, and an
  // old full-name Red Tail link still opens its listing.
  console.log('Browser checks: old links and private slugs');
  {
    const legacy = await openWith('tests/fixtures/tracking.csv', '?share=Example%20Food%20Pantry');
    check('an old full-name Red Tail link still opens the resource', (await legacy.page.locator('.share-hero').count()) === 1 && /Free groceries/.test(await legacy.page.locator('.card').first().innerText()));
    const legacyEvents = await legacy.page.evaluate(() => (window.dataLayer || []).map(e => Array.from(e)).filter(e => e[0] === 'event' && e[1] === 'shared_link_open').map(e => e[2]));
    check('an old full-name link still reports the new resource key', legacyEvents.length === 1 && legacyEvents[0].resource_key === 'example-food-pantry', JSON.stringify(legacyEvents));
    await legacy.context.close();
    const priv = await openWith('tests/fixtures/tracking.csv', '?share=example-shelter');
    const cfg = await priv.page.evaluate(() => (window.dataLayer || []).map(e => Array.from(e)).find(e => e[0] === 'config'));
    check('a private share slug never reaches page_location', /share=%28withheld%29/.test((cfg && cfg[2].page_location) || '') && !/example-shelter/.test(JSON.stringify(cfg)), JSON.stringify(cfg && cfg[2]));
    await priv.context.close();
  }

  // Filter taps: the name is recorded in English in both languages, and
  // never empty — a blank filter_name lands in GA4 as (not set).
  console.log('Browser checks: filter taps');
  {
    const { context, page, problems } = await openWith('data/resources-bilingual-2026-10.csv');
    await page.click('#filters [data-category="Food"]');
    await page.click('#btn-es');
    await page.click('#filters [data-category="Medical"]');
    const filters = await page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry))
      .filter(entry => entry[0] === 'event' && entry[1] === 'filter_select').map(entry => entry[2]));
    check('a category tap sends filter_name in English in both languages',
      filters.length === 2 && filters[0].filter_name === 'Food support' && filters[1].filter_name === 'Medical care', JSON.stringify(filters));
    check('a category tap never sends an empty filter_name',
      filters.length === 2 && filters.every(f => typeof f.filter_name === 'string' && f.filter_name !== ''), JSON.stringify(filters));
    check('a category tap keeps the category filter group',
      filters.length === 2 && filters.every(f => f.filter_group === 'category'), JSON.stringify(filters));
    check('no errors (filter taps)', problems.length === 0, problems.join(' | '));
    await context.close();
  }

  // Domestic violence privacy: a sheet typo, a DV abbreviation, a Spanish
  // name, and a DV clinic filed under Legal all stay private. The category
  // total is the point, though, so clicks still count with their category
  // and click type while the name and link stay withheld. Searching a
  // private listing by name is withheld too, and Quick exit follows the
  // same rule as analytics.
  console.log('Browser checks: domestic violence privacy');
  {
    const { context, page, problems } = await openWith('tests/fixtures/dv-privacy.csv');
    await page.evaluate(() => document.querySelectorAll('.card a').forEach(link => link.addEventListener('click', event => event.preventDefault())));
    await page.locator('.card', { hasText: 'Harbor Light House' }).locator('.btn-web').click();
    await page.locator('.card', { hasText: 'Cedar Point' }).locator('.btn-call').click();
    await page.locator('.card', { hasText: 'Willow Legal Clinic' }).locator('.btn-web').click();
    await page.locator('.card', { hasText: 'Amanecer Legal Clinic' }).locator('.btn-web').click();
    await page.locator('.card', { hasText: 'Domestic Cleaning Cooperative' }).locator('.btn-web').click();
    const clicks = await page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry)).filter(entry => entry[0] === 'event' && entry[1] === 'resource_click').map(entry => entry[2]));
    const withheld = click => Boolean(click) && click.resource_name === '(withheld)' && click.link_url === '(withheld)' && click.resource_key === '(withheld)';
    check('a category typo still counts by category only, with name and link withheld',
      withheld(clicks[0]) && clicks[0].resource_category === 'Domestic Violence' && clicks[0].click_type === 'website', JSON.stringify(clicks[0]));
    check('a DV abbreviation still counts as a domestic violence call',
      withheld(clicks[1]) && clicks[1].resource_category === 'Domestic Violence' && clicks[1].click_type === 'call', JSON.stringify(clicks[1]));
    check('a DV clinic under Legal is counted without its name or link',
      withheld(clicks[2]) && clicks[2].resource_category === 'Legal', JSON.stringify(clicks[2]));
    check('a Spanish domestic violence name keeps a listing private',
      withheld(clicks[3]) && clicks[3].resource_category === 'Legal', JSON.stringify(clicks[3]));
    check('an unrelated listing with "domestic" in its name keeps its name',
      Boolean(clicks[4]) && clicks[4].resource_name === 'Domestic Cleaning Cooperative', JSON.stringify(clicks[4]));
    check('aggregate domestic violence clicks still count',
      clicks.filter(click => click.resource_category === 'Domestic Violence').length === 2, JSON.stringify(clicks));

    const searches = async term => {
      await page.fill('#search', term);
      await page.waitForTimeout(1700);
      return page.evaluate(() => (window.dataLayer || []).map(entry => Array.from(entry))
        .filter(entry => entry[0] === 'event' && entry[1] === 'resource_search').map(entry => entry[2].search_term));
    };
    for (const term of ['Harbor Light', 'harb', 'Luz del Puerto', 'Amanecer']) {
      const sent = await searches(term);
      check(`a private listing name search is withheld: "${term}"`, sent[sent.length - 1] === '(withheld)', `sent: ${sent[sent.length - 1]}`);
    }
    const ordinary = await searches('clinic');
    check('a shared word like "clinic" still reaches reports', ordinary[ordinary.length - 1] === 'clinic', `sent: ${ordinary[ordinary.length - 1]}`);

    await page.fill('#search', '');
    await page.click('[data-category="Legal"]');
    await page.waitForTimeout(200);
    check('Quick exit shows in a category that contains a private listing', await page.locator('#quick-exit').isVisible());
    await page.click('[data-category="Food"]');
    await page.waitForTimeout(200);
    check('Quick exit still hides where no private listing is in view', !(await page.locator('#quick-exit').isVisible()));
    check('no errors (domestic violence privacy)', problems.length === 0, problems.join(' | '));
    await context.close();

    const shared = await openWith('tests/fixtures/dv-privacy.csv', '?share=Willow%20Legal%20Clinic%20%E2%80%93%20DV%20Walk-In');
    check('Quick exit shows on a shared DV clinic filed under Legal',
      (await shared.page.locator('.card').count()) === 1 && await shared.page.locator('#quick-exit').isVisible());
    check('no errors (shared private listing)', shared.problems.length === 0, shared.problems.join(' | '));
    await shared.context.close();
  }

  await browser.close();
  server.close();
}

(async () => {
  staticChecks();
  await browserChecks();
  console.log(`\n${passes} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log(failures.map(label => `  - ${label}`).join('\n'));
    process.exit(1);
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
