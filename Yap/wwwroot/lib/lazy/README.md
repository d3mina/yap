# Lazy Vendor Modules

Files in this directory are not precached by the service worker and are not preloaded at page start.
`ShellAssets.cs` scans only top-level `wwwroot/lib/*.js`, so modules here load on demand through dynamic `import()`.
The service worker caches each file on first use under `SHELL_CACHE`, and `Program.cs` serves `?v=<build>` with immutable caching and Brotli compression.

## `mediabunny.min.js`

- Package: `mediabunny` `1.66.7` (https://mediabunny.dev/)
- License: Mozilla Public License 2.0 (MPL-2.0)
- Purpose: On-device video compression via WebCodecs on slow connections (`js/media-compress.js`).
- Rebuild command (in a temporary directory):

```bash
npm install mediabunny@1.66.7 esbuild
cat > entry.mjs << 'EOF'
export {
  Input, Output, Conversion, BlobSource, BufferTarget,
  MP4, QTFF, WEBM, MATROSKA, Mp4OutputFormat, canEncodeVideo,
} from 'mediabunny';
EOF
npx esbuild entry.mjs --bundle --format=esm --minify --legal-comments=inline \
  --outfile=Yap/wwwroot/lib/lazy/mediabunny.min.js
```
