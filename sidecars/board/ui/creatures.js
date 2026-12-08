/* SPDX-License-Identifier: MIT — Original Better Swarm pixel sprites. */
(() => {
  'use strict';

  const bee = `
    <g class="sprite-motion bee-wings">
      <path fill="var(--wing)" d="M7 12V8h2V6h6v2h3v3h2v3h-9v-2zM16 12V7h2V4h6v2h3v4h-2v3h-7v-1z"/>
      <path fill="var(--shell)" d="M9 8h6v2h2v2h-5v-2H9zM18 7h6v2h-6z" opacity=".8"/>
    </g>
    <path fill="var(--outline)" d="M9 13h4v-2h11v2h4v3h2v6h-2v3h-4v2H12v-2H8v-2H5v-2H2v-2h3v-3h4z"/>
    <path fill="var(--shell)" d="M10 14h4v-2h9v2h4v3h2v4h-2v3h-4v2H13v-2H9v-2H6v-5h4z"/>
    <path fill="var(--shade)" d="M10 14h3v10H9v-2H7v-5h3zM17 12h3v14h-3zM23 23h4v1h-4zM13 24h4v2h-4z"/>
    <path fill="var(--wing)" d="M14 13h3v2h-3zM20 13h3v2h-3zM25 15h2v2h-2z"/>
    <path fill="var(--accent)" d="M7 17h3v5H7zM16 16h3v3h-3zM24 22h3v1h-3z"/>
    <path fill="var(--outline)" d="M26 10h2v2h-2zM24 12h2v3h-2zM24 17h3v3h-3z"/>
    <path fill="var(--wing)" d="M25 17h1v1h-1z"/>`;

  const whale = `
    <path fill="var(--wing)" d="M19 4h2v2h-2zM23 3h2v3h-2zM25 7h3v2h-3zM21 7h2v4h-2z"/>
    <g class="sprite-motion whale-tail">
      <path fill="var(--outline)" d="M2 9h3v2h3v2h4v5H7v-2H4v-2H2zM8 11h2V9h4v2h-1v4H8z"/>
      <path fill="var(--shell)" d="M3 10h2v2h3v2h3v3H7v-2H5v-2H3zM9 11h2v-1h2v2h-1v2H9z"/>
      <path fill="var(--wing)" d="M3 10h2v1H3zM11 10h2v1h-2z"/>
    </g>
    <path fill="var(--outline)" d="M8 15h4v-3h5v-2h9v2h4v4h1v6h-2v3h-4v2H13v-2H9v-2H6v-5h2z"/>
    <path fill="var(--shell)" d="M9 16h4v-3h5v-2h7v2h4v4h1v4h-2v3h-4v2H14v-2h-4v-2H7v-3h2z"/>
    <path fill="var(--wing)" d="M19 12h6v2h-6zM27 14h2v2h-2zM12 22h16v2h-4v2H14v-2h-2z"/>
    <path fill="var(--shade)" d="M12 18h8v2h-2v4h-4v-3h-2z"/>
    <path fill="var(--accent)" d="M14 18h4v2h-4zM26 20h3v2h-3z"/>
    <path fill="var(--outline)" d="M24 16h3v3h-3zM27 21h3v1h-3z"/>
    <path fill="var(--wing)" d="M25 16h1v1h-1z"/>`;

  const crown = '<path fill="#f0bf73" d="M10 5h2v2h2V4h2v3h2V5h2v5H10z"/><path fill="#fff0b8" d="M14 7h2v2h-2z"/>';
  const color = (value, fallback) => /^#[0-9a-f]{6}$/i.test(value || '') ? value : fallback;
  const render = ({ visual = {}, status = 'waiting', queen = false } = {}) => {
    const state = ['working', 'waiting', 'error', 'killed'].includes(status) ? status : 'waiting';
    const creature = visual.creature === 'whale' ? 'whale' : 'bee';
    const shell = color(visual.color, '#a78bfa');
    const wing = color(visual.highlight, '#dfd1ff');
    const accent = color(visual.accent, '#ae83fc');
    const outline = shell.toLowerCase() === '#262934' ? wing : '#211f37';
    return `<svg class="creature ${creature} ${state}${queen ? ' queen' : ''}" style="--shell:${shell};--wing:${wing};--accent:${accent};--outline:${outline}" viewBox="0 0 32 32" shape-rendering="crispEdges" aria-hidden="true"><ellipse class="sprite-shadow" cx="16" cy="28" rx="10" ry="1.5"/>${creature === 'whale' ? whale : bee}${queen ? crown : ''}</svg>`;
  };
  window.BetterSwarmCreatures = { render };
})();
