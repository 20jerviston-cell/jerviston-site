# jerviston-site

One-page marketing site for `jerviston.com` — Astro 5 + Tailwind + GSAP islands, deployed on Cloudflare Pages.

- Build brief, locked decisions, and honesty constraint: `Business/website/BRIEF.md` (not in this repo)
- All marketing copy: finalized externally (`Business/website/COPY.md`); this repo implements it verbatim
- `src/lib/scroll-film.ts`, `src/components/`, `functions/api/contact.ts`: adapted from `Business/website/reference/`

## Commands

```bash
npm install
npm run dev      # local dev
npm run build    # static build → dist/
npm run preview  # preview build
```

## Deploy

Cloudflare Pages connected to this repo. Build command `npm run build`, output dir `dist`.
Pages Function `/api/contact` requires two encrypted secrets (`N8N_WEBHOOK_URL`, `N8N_SHARED_SECRET`)
and a KV namespace binding `LEADS_KV` — configured in the Cloudflare dashboard, never committed.
