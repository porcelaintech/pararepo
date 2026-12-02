# Publishing macOS updates

Pararepo uses Sparkle for desktop update checks. The web dashboard also works independently and only shows the update button when the native bridge is present. Installations with no updater can switch to the first updater-enabled release by quitting Pararepo and replacing the app in its current Applications folder.

## Configure the release machine once

- Use the official [Sparkle 2.9.6 archive](https://github.com/sparkle-project/Sparkle/releases/tag/2.9.6). Its SHA-256 is `52bf9e88cdd972fc0c81501377a880e90d47031bd8ca5462488f843e2609e192`. This Sparkle version supports the macOS 11 deployment target. Set `PARAREPO_SPARKLE_DIR` to the extracted directory.
- Run Sparkle’s `bin/generate_keys --account pararepo-updates` once. Keep the private key in a protected Keychain with a secure backup. Set `PARAREPO_UPDATE_PUBLIC_KEY` to the printed public key for every build. Keep the key stable across releases.
- Set `PARAREPO_DEVELOPER_ID` to the Developer ID Application identity. Store your Apple notarization credentials using `xcrun notarytool store-credentials`. Set `PARAREPO_NOTARY_PROFILE` to that Keychain profile name.
- Serve the signed feeds under `updates/en/appcast.xml` and `updates/zh/appcast.xml` on the public release repository’s GitHub Pages site.

## Publish a version

Use the same clean, fixed commit for both editions. Set `PARAREPO_UPDATE_BUILD` to a positive integer greater than the last published build number, even if the product version skips a release. The visible version comes from `package.json`. Keep the lowest supported macOS version nondecreasing if you publish just one item per feed. Before raising that minimum, retain the last compatible signed update in each feed using Sparkle’s appcast tooling.

```sh
node scripts/package.mjs --language zh --out "$PWD/dist"
node scripts/package.mjs --language en --out "$PWD/dist"
node scripts/prepare-update-feeds.mjs X.Y.Z dist release-notes pages/updates
```

Provide `release-notes/zh.html` and `release-notes/en.html`. The package tool signs and notarizes the DMGs. The feed tool validates both DMGs, signs the update archives and feeds with the Sparkle key, and generates immutable tag-specific URLs. It uses the named Keychain account by default and accepts a private key file via `PARAREPO_UPDATE_KEY_FILE` in an isolated release environment.

Publish the stable GitHub Release `vX.Y.Z` with both language-specific DMGs. Verify both public download links return the verified files. Then publish both generated feeds together in one GitHub Pages deployment. Open each HTTPS feed and confirm its item points to the matching language asset. Leave a GitHub Release note for users who still need the one-time DMG replacement.
