import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  // Relative asset URLs so the build works at any path, e.g. GitHub Pages' /<repo>/.
  base: './',
  plugins: [react()],
  build: {
    // Source maps for LaunchDarkly error monitoring. "hidden" leaves out the sourceMappingURL
    // comment; the deploy workflow uploads the .map files to LaunchDarkly, then deletes them, so
    // they're never published.
    sourcemap: 'hidden',
  },
  define: {
    // Reported as the service version in LaunchDarkly observability. GitHub Actions sets GITHUB_SHA.
    __APP_VERSION__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 7) ?? 'dev'),
  },
})
