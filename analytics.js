// Google Analytics 4 bootstrap for property G-S3BPY8ZED8.
//
// This lives in its own file rather than inline in index.html because the page
// ships a Content-Security-Policy with `script-src 'self'`. An inline block
// would need 'unsafe-inline' or a hash that has to be recomputed on every edit;
// a same-origin file needs neither, and keeps the CSP strict for everything else.
//
// The gtag.js loader itself is a separate <script async> tag in index.html, and
// googletagmanager.com is allowlisted in script-src for it. Load order does not
// matter: both this file and the loader push to the same window.dataLayer, and
// gtag.js drains whatever is queued when it arrives.
//
// What this file counts, and what it refuses to count, follows the December
// 18, 2026 policy analytics plan. Every custom event goes through the one
// track() helper below, which stamps the guide language, the kind of view and
// staff-versus-public traffic, drops anything the plan's schema doesn't name,
// and refuses event names outside the schema altogether. Domestic violence
// listings are counted by category and click type only, in every event, and
// sensitive searches keep their words. No names, emails, phone numbers or
// individual IDs of visitors are collected anywhere here.
window.dataLayer = window.dataLayer || [];
function gtag() { dataLayer.push(arguments); }
gtag('js', new Date());

// One title for every view of the site, so GA4 reports a single page title.
// Filters, search, the language toggle and shared links never change it, and
// page_title is set explicitly for every event, so a browser's own page
// translation (which rewrites document.title) cannot split the reports either.
var SITE_TITLE = 'Red Tail Crossing Resource Guide · Community Corp Santa Monica';
document.title = SITE_TITLE;
gtag('set', { page_title: SITE_TITLE });

var pageParams = new URLSearchParams(window.location.search);

// Staff mode: ?staff=1 marks this browser as staff, ?staff=0 clears it.
// At this guide's traffic, staff checking links from home or a phone is a
// measurable share of the data, and IP filtering alone won't catch it. The
// flag is shared by both guides on purpose — they live on the same origin,
// and someone who is staff on one is staff on the other.
var STAFF_KEY = 'ccsm-guide-staff';
var isStaffBrowser = false;
try {
  if (pageParams.get('staff') === '1') window.localStorage.setItem(STAFF_KEY, '1');
  if (pageParams.get('staff') === '0') window.localStorage.removeItem(STAFF_KEY);
  isStaffBrowser = window.localStorage.getItem(STAFF_KEY) === '1';
} catch (error) { /* storage blocked: this browser counts as public */ }

// How the visit started, before app.js refines it (an unknown category link
// becomes the directory, a failed load becomes load_error).
var initialViewType = pageParams.get('share') ? 'shared_resource'
  : pageParams.get('category') ? 'shared_category'
  : 'directory';

// Page location hygiene. A shared link names one resource, possibly a
// domestic violence shelter; a category link can name that category; an old
// ?q= link carries whatever was typed; ?staff= is an internal switch. None
// of them goes to Google, even withheld — entry_type on guide_load carries
// what reporting needs, and page paths stop fragmenting. UTM parameters
// stay, since GA4 needs them to say which promotion brought someone here.
['share', 'category', 'q', 'staff'].forEach(function (key) { pageParams.delete(key); });
var pageQuery = pageParams.toString();

gtag('config', 'G-S3BPY8ZED8', {
  page_location: window.location.origin + window.location.pathname + (pageQuery ? '?' + pageQuery : ''),
  page_title: SITE_TITLE,
  // Visits are counted, never joined to Google accounts or used for ads.
  allow_google_signals: false,
  allow_ad_personalization_signals: false
});

// Custom GA4 events, sent with gtag() so they reach GA4 with their
// parameters (a plain dataLayer push would need a Tag Manager tag to forward
// it, and the old container never did). The listeners below use
// document-level delegation because app.js renders cards from the sheet after
// load and re-renders them on search, filter and language changes. Click
// listeners use the capture phase so they read the clicked element, and flush
// any pending search, before app.js replaces or clears it.
(function () {
  var UNKNOWN = 'unknown';
  var WITHHELD = '(withheld)';
  var viewType = initialViewType;

  // The plan's schema, as an allowlist: these events, with these parameters
  // beyond the common three, and nothing else. A future edit that tries to
  // add a parameter carrying typed text, or a whole new event, gets refused
  // here and caught by the tests rather than quietly reaching Google.
  var ALLOWED_EVENTS = {
    guide_load: ['load_status', 'error_type', 'listing_count', 'load_ms', 'connection_bucket', 'entry_type'],
    filter_select: ['filter_name', 'filter_group', 'result_count'],
    resource_search: ['search_term', 'search_topic', 'search_outcome', 'result_count', 'active_category'],
    resource_impression: ['resource_name', 'resource_key', 'resource_category', 'discovery_method', 'result_position_bucket'],
    resource_expand: ['resource_name', 'resource_key', 'resource_category', 'detail_section'],
    resource_click: ['resource_name', 'resource_key', 'resource_category', 'click_type', 'click_intent', 'link_url', 'discovery_method', 'result_position_bucket', 'transport_type'],
    resource_share: ['resource_name', 'resource_key', 'resource_category', 'share_method'],
    guide_share: ['share_scope', 'resource_category', 'share_method', 'listing_count'],
    shared_link_open: ['link_scope', 'link_outcome', 'resource_name', 'resource_key', 'resource_category'],
    language_select: [],
    results_expand: ['active_category', 'result_count']
  };
  var VIEW_TYPES = ['directory', 'shared_resource', 'shared_category', 'load_error'];

  function track(eventName, params) {
    var allowed = ALLOWED_EVENTS[eventName];
    if (!allowed) return false;
    // On every event, so no report ever has to say (not set) for a dimension
    // the code controls. Language is read at event time, so language_select
    // carries the language someone just chose. traffic_type is always sent,
    // public included, for the same reason.
    var out = {
      guide_language: document.documentElement.lang === 'es' ? 'es' : 'en',
      view_type: viewType,
      traffic_type: isStaffBrowser ? 'internal' : 'public'
    };
    allowed.forEach(function (key) {
      var value = params ? params[key] : undefined;
      if (value !== undefined && value !== null) out[key] = value;
    });
    gtag('event', eventName, out);
    return true;
  }
  track.setViewType = function (next) {
    if (VIEW_TYPES.indexOf(next) !== -1) viewType = next;
  };
  window.guideTrack = track;

  function cleanText(el) {
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  // ── Search ────────────────────────────────────────────────────────────────
  // The old code waited for a 1.5-second typing pause, so someone who typed
  // "rent" and tapped a result right away never sent the event, and clearing
  // the box cancelled the pending one — failed searches, the most useful
  // signal in the system, were the most undercounted. Now each keystroke
  // saves a snapshot of the search as it stands (words, result count, active
  // category), and the snapshot flushes on Enter, blur, clear, page hide, a
  // category tap, or before a result click, whichever comes first. The pause
  // timer is only the last resort for someone who just reads the results.
  var SEARCH_DEBOUNCE_MS = 1500;
  // Searches that could expose someone are counted without the words typed:
  // abuse, immigration status, self-harm, and sexual or reproductive health.
  var SENSITIVE_SEARCH = new RegExp([
    'abus', 'violen', '\\bdv\\b', 'domestic', 'dom[eé]stic', 'shelter', 'refugio', 'maltrat',
    'assault', 'asalto', 'stalk', 'acoso', 'traffick', '\\btrata\\b', '\\brape', 'violaci',
    'immigra', 'inmigra', 'undocumented', 'indocumentad', 'deport', '\\bice\\b', 'asylum', 'asilo',
    'visa', 'daca', 'green card', 'citizenship', 'ciudadan',
    'suicid', 'self.?harm', 'overdose', 'sobredosis',
    '\\bhiv', '\\bvih', '\\bstd\\b', '\\bsti\\b', 'pregnan', 'embaraz', 'abort'
  ].join('|'), 'i');
  // People sometimes type their own phone number, email or case number.
  var PERSONAL_DETAILS = /@|\d[\d\s().-]{5,}\d/;
  var searchTimer = null;
  var pendingSearch = null;

  function flushSearch() {
    clearTimeout(searchTimer);
    if (!pendingSearch) return;
    var snapshot = pendingSearch;
    pendingSearch = null;
    // The concept list above can't know what the listings are called, so
    // app.js also checks the term against private listing names. Searching
    // a shelter by name shouldn't hand Google the name clicks withhold.
    var withheld = SENSITIVE_SEARCH.test(snapshot.term) || PERSONAL_DETAILS.test(snapshot.term)
      || (typeof isPrivateSearchTerm === 'function' && isPrivateSearchTerm(snapshot.term));
    var found = snapshot.result_count > 0;
    track('resource_search', {
      // Lowercased and trimmed when the snapshot was taken, so "Rent" and
      // "rent" are one row. The topic is sent even when the words aren't:
      // "someone searched for domestic violence help and found listings" is
      // aggregate demand, not a disclosure.
      search_term: withheld ? WITHHELD : snapshot.term,
      search_topic: typeof getSearchTopic === 'function' ? getSearchTopic(snapshot.term) : 'unmatched',
      search_outcome: (withheld ? 'withheld_' : '') + (found ? 'results' : 'no_results'),
      result_count: snapshot.result_count,
      active_category: snapshot.active_category
    });
    // search_no_results is retired: search_outcome says the same thing, and
    // keeping both would invite double counting.
  }
  track.flushSearch = flushSearch;

  document.addEventListener('input', function (event) {
    var input = event.target;
    if (!(input instanceof Element) || input.id !== 'search') return;
    var term = input.value.trim().toLowerCase().replace(/\s+/g, ' ');
    // Deleting the search by hand is a clear, and the snapshot taken on the
    // last keystroke is the search that gets reported.
    if (!term) { flushSearch(); return; }
    // No directory is being searched in these views, so there is no honest
    // result count to report.
    if (viewType === 'load_error' || viewType === 'shared_resource') return;
    // app.js renders on the input itself, before this document listener
    // runs, and stamps the match count and category on #grid.
    var grid = document.getElementById('grid');
    var count = grid ? Number(grid.getAttribute('data-result-count')) : NaN;
    pendingSearch = {
      term: term,
      result_count: isNaN(count) ? 0 : count,
      active_category: (grid && grid.getAttribute('data-active-category')) || 'All'
    };
    clearTimeout(searchTimer);
    searchTimer = setTimeout(flushSearch, SEARCH_DEBOUNCE_MS);
  });

  document.addEventListener('keydown', function (event) {
    if (event.target instanceof Element && event.target.id === 'search' && event.key === 'Enter') flushSearch();
  });
  document.addEventListener('focusout', function (event) {
    if (event.target instanceof Element && event.target.id === 'search') flushSearch();
  });
  // Phones often hide the page without a clean unload, so listen for both.
  window.addEventListener('pagehide', flushSearch);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushSearch();
  });

  // ── Clicks ────────────────────────────────────────────────────────────────
  function getClickType(link) {
    // Directions is the address map link, known by its class rather than
    // guessed from the URL. It used to fall through to "website", so every
    // tap on an address inflated the website total.
    if (link.classList.contains('card-map-link')) return 'directions';
    if (link.classList.contains('btn-report')) return 'report_error';
    // The Share menu's email link writes to a friend, not to the listing.
    if (link.classList.contains('share-option')) return 'share_email';
    var href = link.getAttribute('href') || '';
    if (/^tel:/i.test(href)) return 'call';
    if (/^mailto:/i.test(href)) return 'email_provider';
    return 'website';
  }

  // Headline numbers filter to contact. Reporting a bad phone number and
  // emailing a friend are real actions worth keeping, but neither one means
  // someone reached help.
  var CLICK_INTENTS = {
    call: 'contact', website: 'contact', directions: 'contact',
    email_provider: 'contact', share_email: 'share', report_error: 'report'
  };

  function cleanLinkUrl(link, clickType) {
    // Destination type only for anything that isn't a plain web address.
    // Email links carry a composed subject and body (the listing's name, a
    // whole category, a report template) that GA4 truncates at 100
    // characters anyway, so they were noisy and useless. A phone number is
    // public listing information, but the listing's name and key already say
    // which number it was, and "phone" keeps PII-shaped values out of GA4.
    if (clickType === 'call') return 'phone';
    if (clickType === 'email_provider' || clickType === 'share_email' || clickType === 'report_error') return 'email';
    var href = link.href || link.getAttribute('href') || UNKNOWN;
    try {
      // Origin and path only: this drops the guide's own UTM tags, any query
      // the listing arrived with, and the street address in a maps link.
      var url = new URL(href);
      return url.origin + url.pathname;
    } catch (error) {
      return href.split(/[?#]/)[0] || UNKNOWN;
    }
  }

  // app.js puts the listing's sheet name, category key, share key, discovery
  // method and position bucket on each card (and name, category and key on
  // the Resident Services fallback links). Those stay in English whichever
  // language is on screen, and a browser's own page translation never
  // touches them, so one listing is one row in GA4. Visible text is only a
  // fallback for the name.
  function getResourceParams(link) {
    var source = link.closest('[data-track-name]');
    var card = link.closest('.card');
    var name = (source && source.getAttribute('data-track-name')) || cleanText(card && card.querySelector('.card-name'));
    var category = (source && source.getAttribute('data-track-category')) || cleanText(card && card.querySelector('.card-category'));
    // No name, no event: an unnameable click is dropped rather than recorded
    // as 'unknown', so every resource_click in GA4 points at a named source.
    if (!name) return null;
    // Domestic violence listings (and any listing marked private by app.js)
    // are counted under their category only: no name, key or link, since any
    // of those would name the shelter or clinic.
    var hidden = Boolean(source && source.hasAttribute('data-track-private'));
    var clickType = getClickType(link);
    var grid = document.getElementById('grid');
    return {
      params: {
        resource_name: hidden ? WITHHELD : name,
        resource_key: hidden ? WITHHELD : ((source && source.getAttribute('data-track-key')) || UNKNOWN),
        resource_category: category || UNKNOWN,
        click_type: clickType,
        click_intent: CLICK_INTENTS[clickType],
        link_url: hidden ? WITHHELD : cleanLinkUrl(link, clickType),
        // Cards carry how they were found and where they sat. The Resident
        // Services fallback isn't a card, so it takes the current view's
        // discovery method and no position.
        discovery_method: (card && card.getAttribute('data-track-discovery'))
          || (grid && grid.getAttribute('data-discovery-method')) || undefined,
        result_position_bucket: (card && card.getAttribute('data-track-position')) || undefined,
        // Beacon transport, so a call tap isn't lost when the dialer takes
        // over the phone.
        transport_type: 'beacon'
      },
      onCard: Boolean(card)
    };
  }

  // A resource link is any link on a listing card (directory, shared page or
  // pinned listing alike) or any link marked with data-track-name.
  function findResourceLink(target) {
    var link = target.closest('a[href]');
    if (!link || !(link.closest('.card') || link.closest('[data-track-name]'))) return null;
    return link;
  }

  function trackResourceClick(link) {
    var found = getResourceParams(link);
    if (!found) return;
    track('resource_click', found.params);
    // Emailing one listing is also a share. Both events fire on purpose:
    // click_intent keeps it out of the contact headline, and resource_share
    // is where copied, emailed and printed listings sit side by side.
    if (found.params.click_type === 'share_email' && found.onCard) {
      track('resource_share', {
        resource_name: found.params.resource_name,
        resource_key: found.params.resource_key,
        resource_category: found.params.resource_category,
        share_method: 'email'
      });
    }
  }

  // A middle-click (open in a new tab) fires auxclick, not click.
  document.addEventListener('auxclick', function (event) {
    if (event.button !== 1 || !(event.target instanceof Element)) return;
    var link = findResourceLink(event.target);
    if (link) { flushSearch(); trackResourceClick(link); }
  }, true);

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!(target instanceof Element)) return;
    // Capture phase, so the pending search is reported with the results it
    // actually produced — before app.js clears the box, changes the
    // category, or the visitor leaves for a provider's site. Category taps
    // themselves are reported by app.js, which knows the resulting count.
    if (target.closest('a[href], [data-category], [data-action="clear-search"], [data-action="clear-all"]')) {
      flushSearch();
    }
    var link = findResourceLink(target);
    if (link) trackResourceClick(link);
  }, true);

  // ── Impressions ───────────────────────────────────────────────────────────
  // A card at least half visible for a full second counts once per listing
  // per rendered view. app.js passes a signature of the view (category and
  // search words, or the shared link), so re-renders that don't genuinely
  // change the view — Show more, Read more, switching language — don't
  // recount cards already seen, and a real category or search change does.
  // An impression means a card was on screen, not that anyone read it; it's
  // the denominator that tells zero clicks apart from zero visibility.
  var impressionSignature = null;
  var impressionsSeen = Object.create(null);
  var impressionObserver = null;
  var impressionTimers = new WeakMap();

  function observeCards(signature) {
    if (signature !== impressionSignature) {
      impressionSignature = signature;
      impressionsSeen = Object.create(null);
    }
    if (impressionObserver) impressionObserver.disconnect();
    impressionObserver = null;
    if (!('IntersectionObserver' in window)) return;
    impressionObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        var card = entry.target;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          if (impressionTimers.has(card)) return;
          impressionTimers.set(card, setTimeout(function () {
            impressionTimers.delete(card);
            var key = card.getAttribute('data-track-key') || '';
            // The grid may have been rebuilt under the timer; a detached
            // card, or one already counted in this view, sends nothing.
            if (!card.isConnected || !key || impressionsSeen[key]) return;
            impressionsSeen[key] = true;
            if (impressionObserver) impressionObserver.unobserve(card);
            var hidden = card.hasAttribute('data-track-private');
            track('resource_impression', {
              resource_name: hidden ? WITHHELD : card.getAttribute('data-track-name'),
              resource_key: hidden ? WITHHELD : key,
              resource_category: card.getAttribute('data-track-category') || UNKNOWN,
              discovery_method: card.getAttribute('data-track-discovery') || undefined,
              result_position_bucket: card.getAttribute('data-track-position') || undefined
            });
          }, 1000));
        } else if (impressionTimers.has(card)) {
          clearTimeout(impressionTimers.get(card));
          impressionTimers.delete(card);
        }
      });
    }, { threshold: [0.5] });
    document.querySelectorAll('#grid .card[data-track-key]').forEach(function (card) {
      if (!impressionsSeen[card.getAttribute('data-track-key')]) impressionObserver.observe(card);
    });
  }
  track.observeCards = observeCards;
})();
