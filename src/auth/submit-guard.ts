import { createHash } from 'node:crypto';

// Constant bytes only, permitted by hash on login and consent pages. Keep
// the submitter enabled so its approve/deny value reaches the server.
const source = `(() => {
  const form = document.querySelector('form');
  const buttons = form.querySelectorAll('button');
  const status = form.querySelector('[role="status"]');
  form.addEventListener('submit', event => {
    if (form.hasAttribute('aria-busy')) {
      event.preventDefault();
      return;
    }
    form.setAttribute('aria-busy', 'true');
    buttons.forEach(button => button.setAttribute('aria-disabled', 'true'));
    status.textContent = 'Submitting…';
  });
  window.addEventListener('pageshow', () => {
    form.removeAttribute('aria-busy');
    buttons.forEach(button => button.removeAttribute('aria-disabled'));
    status.textContent = '';
  });
})();`;

export const submitGuard = `<p role="status"></p>\n  <script>${source}</script>`;
export const submitGuardHash = createHash('sha256').update(source).digest('base64');
