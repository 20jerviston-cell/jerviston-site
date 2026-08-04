import { defineConfig } from 'astro/config';
import tailwind from '@astrojs/tailwind';

// One-page static marketing site for jerviston.com.
// Deployed on Cloudflare Pages (build: `npm run build`, output: `dist`).
// Pages Functions live in /functions (contact form proxy) — no adapter needed for static output.
export default defineConfig({
  site: 'https://jerviston.com',
  output: 'static',
  // Base styles come from src/styles/global.css (imported in Base.astro);
  // disable the integration's own injection to avoid double preflight.
  integrations: [tailwind({ applyBaseStyles: false })],
});
