import { PLUGIN_MANIFESTS } from './scripts/stamp-plugin-version.mjs'

export default {
  branches: ['main'],
  tagFormat: 'v${version}',
  plugins: [
    // plugin/skills is what agents read, so a docs(plugin) change to SKILL.md or admin.md must ship.
    ['@semantic-release/commit-analyzer', { preset: 'conventionalcommits', releaseRules: [{ type: 'docs', scope: 'plugin', release: 'patch' }] }],
    ['@semantic-release/release-notes-generator', { preset: 'conventionalcommits' }],
    '@semantic-release/npm',
    './scripts/stamp-plugin-version.mjs',
    // Commits the stamped plugin versions back to main, so plugin installs see each release.
    // package.json stays 0.0.0-development; npm takes the version from the release.
    ['@semantic-release/git', { assets: PLUGIN_MANIFESTS, message: 'chore(release): ${nextRelease.version} [skip ci]' }],
    '@semantic-release/github',
  ],
}
