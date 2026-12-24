import fs from 'fs';
import path from 'path';
import { q, get1 } from './db.js';
import { publicGuide, publicItinerary, publicReview, publicPost } from './serialize.js';

// Server-side SEO for the SPA. The client is a bare <div id="root"> shell, so
// Googlebot saw an identical 1 KB page with the homepage title on every guide
// URL and reported them as "Soft 404". Here each indexable route gets its own
// title/description/canonical plus its full content inside #root (React's
// createRoot replaces it on mount), and unknown slugs return a real 404.
//
// Guide and blog pages also embed their API payload as #ltg-data, which the
// client renders from directly. Googlebot does not reliably complete /api calls,
// and a missed one used to turn the page into "Guide not found" with a 200.
// Anything that rewrites /api responses must be applied to the embedded data too.

const SITE = (process.env.PUBLIC_SITE_URL || 'https://localtourguides.tertiaryinfotech.com').replace(/\/$/, '');
const BRAND = 'LocalTourGuides';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const clip = (s, n = 158) => {
  const t = String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : t;
};

const STATIC_PAGES = ['/', '/guides', '/blog', '/how-it-works', '/verification', '/privacy'];

// Every indexable SPA route needs its own title + self-canonical. Before this,
// these pages got the bare shell (homepage title, no canonical), so GSC grouped
// them as "Duplicate without user-selected canonical".
const STATIC_META = {
  '/': {
    title: `${BRAND} — Explore Like a Local, With a Local`,
    description: 'Book verified local tour guides across Asia for private, personalised tours and itineraries built by people who live there.',
    body: '<h1>Explore like a local, with a local</h1><p>Book verified local tour guides for private, personalised tours.</p>',
  },
  '/guides': {
    title: `Find a Local Tour Guide | ${BRAND}`,
    description: 'Browse verified local tour guides by city and country, compare itineraries and book a private tour with a local.',
    body: '<h1>Find a local tour guide</h1><p>Browse verified local guides by city and country.</p>',
  },
  '/blog': {
    title: `Travel Blog — Local Tips and Itineraries | ${BRAND}`,
    description: 'Travel tips, local insights and itinerary ideas from the guides on LocalTourGuides.',
    body: '<h1>Travel blog</h1><p>Local tips and itinerary ideas from our guides.</p>',
  },
  '/how-it-works': {
    title: `How It Works | ${BRAND}`,
    description: 'How booking a local tour guide works on LocalTourGuides, from finding a guide to planning your tour.',
    body: '<h1>How it works</h1><p>Find a verified local guide, plan your tour together and explore like a local.</p>',
  },
  '/verification': {
    title: `Guide Verification | ${BRAND}`,
    description: 'How LocalTourGuides verifies the identity and credentials of every local tour guide on the platform.',
    body: '<h1>Guide verification</h1><p>How we verify every local tour guide.</p>',
  },
  '/privacy': {
    title: `Privacy Policy | ${BRAND}`,
    description: 'How LocalTourGuides collects, uses and protects your personal data.',
    body: '<h1>Privacy policy</h1>',
  },
};

const titleCase = (slug) =>
  String(slug).split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

// Keep in step with client/src/data/destinations.ts. Any other slug is a 404,
// because the client shows "Destination not found" for it.
const DESTINATIONS = {
  singapore: 'Hawker culture, heritage shophouses and secret island escapes in the Lion City.',
  malaysia: 'Street food capitals, colonial quarters and rainforest highlands next door.',
  china: 'Imperial palaces, hidden hutongs and wild sections of the Great Wall.',
  japan: 'Temple mornings, izakaya nights and seasons that transform every street.',
  'south-korea': 'Palace hanbok walks, night markets and coastal temple sunrises.',
};

function destinationMeta(slug) {
  if (!Object.hasOwn(DESTINATIONS, slug)) return null;
  const name = titleCase(slug);
  return {
    title: `Local Tour Guides in ${name} | ${BRAND}`,
    description: `Book a verified local tour guide in ${name} for a private, personalised tour.`,
    body: `<h1>Local tour guides in ${esc(name)}</h1><p>${esc(DESTINATIONS[slug])}</p>`,
  };
}

// The small Markdown subset the blog uses. Input is escaped before any markup is added.
const mdInline = (s) =>
  esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');

function mdToHtml(md) {
  const out = [];
  let list = null;
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of String(md ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const item = line.match(/^(?:([-*])|\d+\.)\s+(.*)$/);
    if (item) {
      const tag = item[1] ? 'ul' : 'ol';
      if (list !== tag) {
        closeList();
        out.push(`<${tag}>`);
        list = tag;
      }
      out.push(`<li>${mdInline(item[2])}</li>`);
      continue;
    }
    closeList();
    if (heading) {
      const level = Math.max(2, heading[1].length);
      out.push(`<h${level}>${mdInline(heading[2])}</h${level}>`);
    } else if (line) {
      out.push(`<p>${mdInline(line)}</p>`);
    }
  }
  closeList();
  return out.join('');
}

// Auth/app screens and unknown paths: still served as the SPA shell (so new
// client routes keep working) but noindex, so they never compete with the
// homepage as duplicates.
const NOINDEX = (title) => ({ title: title ? `${title} | ${BRAND}` : BRAND, description: '', body: '', noindex: true });
const APP_PAGES = { '/login': 'Log in', '/signup': 'Sign up', '/dashboard': 'Dashboard', '/admin': 'Admin' };

async function guideMeta(slug) {
  const row = await get1('SELECT * FROM guides WHERE slug = $1', [slug]);
  if (!row) return null;
  const itinerary = await get1('SELECT * FROM itineraries WHERE guide_id = $1', [row.id]);
  const reviews = await q('SELECT * FROM reviews WHERE guide_id = $1 ORDER BY created_at DESC', [row.id]);
  // Same shape as GET /api/guides/:slug.
  const g = { ...publicGuide(row), itinerary: publicItinerary(itinerary), reviews: reviews.map(publicReview) };
  const it = g.itinerary;
  const place = [g.city, g.country].filter(Boolean).join(', ');
  const itineraryHtml = it
    ? `<h2>Itinerary: ${esc(it.title)}</h2><p>${esc(it.summary)}</p><p>${esc(it.duration)}</p>` +
      `<ul>${it.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` +
      it.stops.map((s) => `<h3>${esc(s.time)} ${esc(s.place)}</h3><p>${esc(s.description)}</p>`).join('')
    : '';
  const reviewsHtml = g.reviews.length
    ? `<h2>Reviews</h2>${g.reviews.map((r) => `<p>${esc(r.author)}: ${esc(r.text)}</p>`).join('')}`
    : '';
  return {
    title: `${g.name} — Local Tour Guide in ${place} | ${BRAND}`,
    description: clip(g.tagline ? `${g.tagline}. ${g.bio}` : g.bio),
    body:
      `<h1>${esc(g.name)}</h1><p>${esc(g.tagline)}</p><p>Local tour guide in ${esc(place)}. ` +
      `Languages: ${esc(g.languages.join(', '))}. ${esc(g.yearsExperience)} years guiding.</p>` +
      `<p>${esc(g.bio)}</p>${itineraryHtml}${reviewsHtml}`,
    embed: { kind: 'guide', slug: g.slug, data: g },
  };
}

async function postMeta(slug) {
  const row = await get1('SELECT * FROM blog_posts WHERE slug = $1', [slug]);
  if (!row) return null;
  // Same shape as GET /api/blog/:slug.
  const p = publicPost(row, { withContent: true });
  return {
    title: `${p.title} | ${BRAND}`,
    description: clip(p.excerpt),
    body: `<article><h1>${esc(p.title)}</h1><p>By ${esc(p.author)}</p>${mdToHtml(p.content)}</article>`,
    embed: { kind: 'post', slug: p.slug, data: p },
  };
}

const NOT_FOUND = { title: `Page not found | ${BRAND}`, description: '', body: '<h1>Page not found</h1>', noindex: true };

// "<" is escaped so content can never close the script element.
const embedTag = (embed) =>
  embed ? `\n    <script type="application/json" id="ltg-data">${JSON.stringify(embed).replace(/</g, '\\u003c')}</script>` : '';

function render(shell, urlPath, meta) {
  if (!meta) return shell;
  const head = [
    `<title>${esc(meta.title)}</title>`,
    meta.description && `<meta name="description" content="${esc(meta.description)}" />`,
    meta.noindex ? '<meta name="robots" content="noindex" />' : `<link rel="canonical" href="${SITE}${esc(urlPath)}" />`,
    `<meta property="og:title" content="${esc(meta.title)}" />`,
    meta.description && `<meta property="og:description" content="${esc(meta.description)}" />`,
    !meta.noindex && `<meta property="og:url" content="${SITE}${esc(urlPath)}" />`,
  ].filter(Boolean).join('\n    ');
  return shell
    .replace(/<meta\s+name="description"[\s\S]*?\/>\s*/, '')
    // Function replacers: content such as "S$78" must not be read as a $ pattern.
    .replace(/<title>[\s\S]*?<\/title>/, () => head)
    .replace('<div id="root"></div>', () => `<div id="root">${meta.body || ''}</div>${embedTag(meta.embed)}`);
}

export function mountSeo(app, dist) {
  const shell = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');

  // The public pages fetch their content from /api at render time. Googlebot's
  // renderer obeys robots.txt for those fetches, so a blanket Disallow: /api/
  // made every guide/blog page render "Guide not found" -> GSC Soft 404. Allow
  // the public read endpoints (longest match wins); private ones stay blocked.
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send(
      `User-agent: *\nAllow: /\nAllow: /api/guides\nAllow: /api/blog\nAllow: /api/tours\nAllow: /api/stats\nDisallow: /api/\nDisallow: /dashboard\nDisallow: /admin\n\nSitemap: ${SITE}/sitemap.xml\n`
    );
  });

  app.get('/sitemap.xml', async (_req, res, next) => {
    try {
      const guides = await q('SELECT slug FROM guides ORDER BY id');
      const posts = await q('SELECT slug, published_at FROM blog_posts ORDER BY published_at DESC');
      const urls = [
        ...STATIC_PAGES.map((p) => `<url><loc>${SITE}${p}</loc></url>`),
        ...guides.map((g) => `<url><loc>${SITE}/guides/${esc(g.slug)}</loc></url>`),
        ...posts.map((p) => {
          const d = new Date(p.published_at);
          const lastmod = Number.isNaN(d.getTime()) ? '' : `<lastmod>${d.toISOString().slice(0, 10)}</lastmod>`;
          return `<url><loc>${SITE}/blog/${esc(p.slug)}</loc>${lastmod}</url>`;
        }),
      ];
      res
        .type('application/xml')
        .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`);
    } catch (err) {
      next(err);
    }
  });

  // SPA fallback for every non-API route.
  app.get(/^(?!\/api).*/, async (req, res) => {
    let meta = null;
    let status = 200;
    try {
      const p = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
      const m = p.match(/^\/(guides|blog)\/([^/]+)$/);
      const d = p.match(/^\/destinations\/([a-z0-9-]+)$/);
      if (STATIC_META[p]) {
        meta = STATIC_META[p];
      } else if (d) {
        meta = destinationMeta(d[1]);
        if (!meta) {
          meta = NOT_FOUND;
          status = 404;
        }
      } else if (APP_PAGES[p]) {
        meta = NOINDEX(APP_PAGES[p]);
      } else if (!m) {
        meta = NOINDEX(null);
      }
      if (m) {
        meta = m[1] === 'guides' ? await guideMeta(decodeURIComponent(m[2])) : await postMeta(decodeURIComponent(m[2]));
        if (!meta) {
          meta = NOT_FOUND;
          status = 404;
        }
      }
    } catch (err) {
      console.error('[seo] meta lookup failed', err);
      meta = null; // fall back to the plain shell rather than failing the page
    }
    res.status(status).type('html').send(render(shell, req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path, meta));
  });
}
