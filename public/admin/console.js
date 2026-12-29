const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]),
  );
const paths = {
  brand:
    '<circle cx="5" cy="18" r="2.5"/><circle cx="18" cy="5" r="2.5"/><circle cx="19" cy="16" r="2.5"/><path d="m7 16 9-9M11 12l6 3"/>',
  servers:
    '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M6 6.5h2m-2 11h2"/>',
  approvals: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7 12 3 3 7-7"/>',
  clients: '<path d="M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0Zm7 10v4"/>',
  account: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V4H4v12h4"/>',
};
const icon = (n) =>
  '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
  paths[n] + '</svg>';
const $ = (selector) => document.querySelector(selector);
const app = $('#app');
const brand = '<div class="brand">' + icon('brand') + ' MCP Hub</div>';
const navigation = { servers: 'Servers', approvals: 'Approvals', clients: 'Clients', account: 'Account' };
const policyLabels = { hidden: 'Hidden', allow: 'Allow', once: 'Confirm each call', timed: 'Timed approval' };
const authLabels = { none: 'None', bearer: 'Bearer token', basic: 'Basic', headers: 'API key headers', oauth: 'OAuth' };
let session, draft, generation = 0;
const path = () => (location.hash.slice(1) || 'servers').split('/').map(decodeURIComponent);
const href = (page, id) => '#' + page + (id === undefined ? '' : '/' + encodeURIComponent(id));
const link = (label, page, id, cls = '') =>
  '<a class="' + cls + '" href="' + esc(href(page, id)) + '">' + esc(label) + '</a>';
const button = (label, action, id = '', cls = '') =>
  '<button type="button" class="' + cls + '" data-action="' + action + '" data-id="' + esc(id) + '">' + esc(label) +
  '</button>';
const submit = (label) => '<button class="primary">' + esc(label) + '</button>';
const code = (value) => '<code>' + esc(value) + '</code>';
const head = (title, description, action = '') =>
  '<header class="head"><div><h1>' + esc(title) + '</h1><p class="muted">' + esc(description) + '</p></div>' + action +
  '</header>';
const card = (title, content) => '<section class="card"><h2>' + esc(title) + '</h2>' + content + '</section>';
const facts = (rows) =>
  '<dl class="data">' + rows.map(([key, value]) => '<dt>' + esc(key) + '</dt><dd>' + value + '</dd>').join('') +
  '</dl>';
const field = (label, control) => '<label>' + esc(label) + control + '</label>';
const input = (name, value = '', extra = '') => '<input name="' + name + '" value="' + esc(value) + '" ' + extra + '>';
const password = (name) => input(name, '', 'type="password" autocomplete="off"');
const otp = (name) => input(name, '', 'required pattern="[0-9]{6}" inputmode="numeric" autocomplete="one-time-code"');
const select = (name, choices, value) =>
  '<select name="' + esc(name) + '">' + Object.entries(choices).map(([k, v]) =>
    '<option value="' + esc(k) + '" ' + (value === k ? 'selected' : '') + '>' + esc(v) + '</option>'
  ).join('') + '</select>';
const form = (name, content, label) =>
  '<form class="form" data-form="' + name + '">' + content + '<div class="actions">' + submit(label) + '</div></form>';
function table(columns, rows, empty = 'No entries yet.') {
  if (!rows.length) return '<div class="tablebox empty">' + esc(empty) + '</div>';
  return '<div class="tablebox"><table><thead><tr>' + columns.map((c) => '<th>' + esc(c) + '</th>').join('') +
    '</tr></thead><tbody>' +
    rows.map((row) => '<tr>' + row.map((value) => '<td>' + value + '</td>').join('') + '</tr>').join('') +
    '</tbody></table></div>';
}
function status(label) {
  const color = ({ up: 'ok', down: 'bad', unauthorized: 'warn', starting: 'warn', pending: 'warn', paused: 'warn', active: 'ok', granted: 'ok' })[label] || '';
  return '<span class="tag"><i class="dot ' + color + '"></i>' +
    esc(({ up: 'Connected', down: 'Disconnected', unauthorized: 'Authorization required', paused: 'Paused', active: 'Active', granted: 'Granted', ungranted: 'No grant', 'server paused': 'Server paused', 'client paused': 'Client paused' })[label] || label) +
    '</span>';
}
const resource = (slug) => location.origin + '/mcp/' + encodeURIComponent(slug);
async function api(url, data) {
  const headers = data === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': session?.csrf || '' };
  const res = await fetch('/admin/api/' + url, {
    method: data === undefined ? 'GET' : 'POST',
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && session?.authenticated && url !== 'login') {
      const current = await fetch('/admin/api/session').then((r) => r.json());
      if (!current.authenticated) {
        session = current;
        await render();
      }
    }
    throw new Error(typeof body?.error === 'string' ? body.error : 'Request failed (' + res.status + ').');
  }
  return body;
}
function notice(message) {
  const el = $('#toast');
  el.textContent = message;
  setTimeout(() => {
    if (el.textContent === message) el.textContent = '';
  }, 3500);
}
function feedback(error) {
  const el = $('#feedback');
  if (el) {
    el.textContent = error.message;
    el.scrollIntoView({ block: 'nearest' });
  } else notice(error.message);
}
async function confirmChoice(text) {
  const dlg = $('#confirm');
  $('#question').textContent = text;
  dlg.returnValue = 'cancel';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.showModal();
  });
}
function shell(section, body) {
  return '<div class="shell"><aside>' + brand + '<nav aria-label="Main navigation">' +
    Object.entries(navigation).map(([key, value]) =>
      '<a href="#' + key + '" ' + (key === section ? 'class="active" aria-current="page"' : '') + '>' + icon(key) +
      esc(value) + '</a>'
    ).join('') + '</nav><footer>Operator console</footer></aside><main><div class="crumb">MCP Hub<span>/</span>' +
    link(navigation[section], section) + '</div><div id="feedback" role="alert"></div>' + body + '</main></div>';
}
function servers(rows, clients) {
  return head(
    'Servers',
    'Manage your MCP connections and published tools.',
    link('+ Add server', 'add', undefined, 'btn primary'),
  ) +
    table(
      ['Server', 'Public path', 'Publication', 'Connection', 'Clients', 'Latest failure', ''],
      rows.map((s) => [
        link(s.name, 'server', s.slug),
        code('/mcp/' + s.slug) + ' ' + button('Copy', 'copy', s.slug, 'link'),
        s.paused ? 'Paused' : 'Published',
        status(s.state) + (s.providerStatus?.warning ? '<br>' + link(s.providerStatus.warning, 'provider', s.slug) : ''),
        clients.filter((c) => c.resources.includes(resource(s.slug))).length,
        s.lastFailure ? link(s.lastFailure.stage.replaceAll('_', ' '), 'activity', s.slug) : '—',
        link('Edit', 'edit', s.slug),
      ]),
      'No MCP servers yet. Add a server to publish your first connection.',
    );
}
function serverDetails(s, clients, activity) {
  const endpoint = resource(s.slug);
  return head(s.name, 'Server details and client access.', link('Edit server', 'edit', s.slug, 'btn')) +
    card(
      'Connect to ChatGPT',
      facts([
        ['Public endpoint', code(endpoint) + ' ' + button('Copy URL', 'copy', s.slug, 'link')],
        ['Upstream', code(s.url)],
        ['Authentication', esc(authLabels[s.auth])],
        ['Connection', status(s.state)],
      ]) +
        '<p class="muted">Use the public endpoint as the connector URL and select OAuth. Sign in and approve access to this server.</p><div class="actions">' +
        button(s.paused ? 'Resume server' : 'Pause server', s.paused ? 'resume' : 'pause', s.slug) +
        button('Delete server', 'delete-server', s.slug) +
        (s.auth === 'oauth' ? link('Provider access', 'provider', s.slug, 'btn') : '') + '</div>',
    ) +
    '<div class="grid">' +
    card('Tool permissions', facts(Object.entries(s.policies).map(([t, p]) => [t, esc(policyLabels[p])])) || '') +
    card(
      'Client access',
      table(
        ['Client', 'Access', 'Actions'],
        clients.map(c => [link(c.name, 'client', c.id), accessStatus(c, endpoint), resourceActions(c, endpoint)]),
        'No clients registered.',
      ),
    ) + '</div>' +
    card(
      'Activity',
      facts([['Successful calls', esc(activity.successes)], [
        'Latest event',
        esc(activity.events[0]?.detail ?? 'No events yet'),
      ]]) + link('View activity', 'activity', s.slug),
    );
}
function authFields(method, s) {
  const remembered = s?.auth === method;
  const secretLabel = remembered ? ' (blank keeps the stored value)' : '';
  if (method === 'bearer') return field('Bearer token' + secretLabel, password('bearer'));
  if (method === 'basic') {
    return field('Username', input('username', s?.username, 'autocomplete="off"')) +
      field('Password' + secretLabel, password('password'));
  }
  if (method === 'headers') {
    return field(
      'Headers · one name: value per line',
      '<textarea rows="3" name="headers" spellcheck="false" autocomplete="off">' + esc(
        (s?.headerNames || []).map((n) => n + ': ').join('\n'),
      ) + '</textarea>',
    ) + (remembered ? '<small>Leave an existing value blank to retain it.</small>' : '');
  }
  if (method !== 'oauth') return '';
  const o = s?.oauth || {};
  return field(
    'Registration',
    select(
      'mode',
      { dcr: 'Dynamic registration', static: 'Pre-registered client', cimd: 'Client metadata document' },
      o.mode,
    ),
  ) +
    field(
      'Grant',
      select('grant', { authorization_code: 'Authorization code', client_credentials: 'Client credentials' }, o.grant),
    ) +
    field('Client ID (pre-registered)', input('clientId', o.clientId)) +
    field('Client secret' + secretLabel, password('clientSecret')) +
    field(
      'Client authentication',
      select('clientAuth', {
        '': 'Provider default',
        client_secret_basic: 'Client secret (Basic)',
        client_secret_post: 'Client secret (POST)',
        private_key_jwt: 'Private key JWT',
      }, o.clientAuth),
    ) +
    field('Scopes · space separated', input('scopes', (o.scopes || []).join(' ')));
}
function editor(s) {
  draft = { server: s, ticket: null };
  return head(s ? 'Edit ' + s.name : 'Add server', 'Test the connection and select which tools to publish.') +
    '<form class="form" data-form="publish">' +
    card(
      'Connection',
      field('Name', input('name', s?.name, 'required maxlength="80"')) +
        field(
          'Public path identifier',
          input('slug', s?.slug, 'required pattern="[a-z0-9][a-z0-9\\-]{0,47}" ' + (s ? 'readonly' : '')),
        ) +
        field('Upstream URL', input('url', s?.url, 'type="url" placeholder="http://umami-mcp:3000/mcp" required')) +
        field('Transport', select('transport', { http: 'Streamable HTTP', sse: 'Legacy SSE' }, s?.transport)) +
        field('Authentication', select('auth', authLabels, s?.auth)) + '<div id="credentials">' +
        authFields(s?.auth, s) + '</div><div class="actions">' + button('Test connection', 'test') +
        '<span id="probe" role="status"></span></div>',
    ) +
    card(
      'Tool permissions',
      '<div id="policies"><small>Test the connection to load the current tool catalog.</small></div>',
    ) +
    '<div class="actions"><button id="publish" class="primary" disabled>' + (s ? 'Save changes' : 'Publish server') +
    '</button>' + link('Cancel', 'servers', undefined, 'btn') + '</div></form>';
}
function connectionData(f) {
  const d = Object.fromEntries(new FormData(f));
  const result = { name: d.name, slug: d.slug, url: d.url, transport: d.transport, auth: d.auth };
  if (d.auth === 'bearer' && d.bearer) result.bearer = d.bearer;
  if (d.auth === 'basic') {
    result.username = d.username;
    if (d.password) result.password = d.password;
  }
  if (d.auth === 'headers') {
    result.headers = Object.create(null);
    for (const line of d.headers.split('\n').filter((l) => l.trim())) {
      const colon = line.indexOf(':');
      if (colon < 1) throw new Error('Enter each header as name: value.');
      result.headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  if (d.auth === 'oauth') {
    result.oauth = { mode: d.mode, grant: d.grant, scopes: d.scopes.trim().split(/\s+/).filter(Boolean) };
    for (const k of ['clientId', 'clientSecret', 'clientAuth']) if (d[k]) result.oauth[k] = d[k];
  }
  return result;
}
function showProbe(result) {
  draft.ticket = result.ticket;
  if (result.authorizationUrl) {
    const target = new URL(result.authorizationUrl);
    if (target.protocol !== 'https:') throw new Error('Provider sign-in requires HTTPS.');
    $('#probe').innerHTML = '<a target="_blank" rel="noopener noreferrer" href="' + esc(target.href) +
      '">Sign in with provider ↗</a> ' + button('Check authorization', 'finish-test');
    return;
  }
  $('#probe').textContent = 'Connected · ' + result.tools.length + ' tools';
  $('#policies').innerHTML =
    (result.tools.length
      ? button('Allow all listed tools', 'allow-all', '', 'link')
      : '<small>No tools advertised.</small>') +
    result.tools.map((t) =>
      '<label class="tool">' + code(t) + select('tool:' + t, policyLabels, draft.server?.policies?.[t] || 'hidden') +
      '</label>'
    ).join('');
  $('#publish').disabled = false;
}
function approvals(rows) {
  return head('Approvals', 'Review pending requests to use protected tools.') +
    table(
      ['Client', 'Server', 'Tool', 'Expires', ''],
      rows.map((r) => [
        esc(r.clientName || r.clientId),
        esc(r.server),
        code(r.tool),
        esc(new Date(r.expiresAt).toLocaleTimeString()),
        link('Review', 'request', r.id),
      ]),
      'No pending approvals.',
    );
}
function reviewText(value) {
  return esc(String(value ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    character => '\\u{' + character.codePointAt(0).toString(16) + '}'));
}
function requestPage(r) {
  const choices = Object.fromEntries(
    r.choices.map((c) => [String(c), c === 'once' ? 'This invocation only' : c + ' minutes · this client and tool']),
  );
  return head('Approval request', 'Verify the client, tool and arguments before granting access.') +
    card(
      'Request',
      facts([
        ['Client', reviewText(r.clientName || r.clientId)],
        ['Client ID', '<code>' + reviewText(r.clientId) + '</code>'],
        ['Server', esc(r.server)],
        ['Tool', '<code>' + reviewText(r.tool) + '</code>'],
        ['Status', esc(r.status)],
        ['Matching code', code(r.code)],
      ]) +
        '<h3>Arguments (read-only)</h3><pre>' + reviewText(r.args || '{}') + '</pre>' +
        (r.argsComplete === false
          ? '<p class="notice">Arguments are truncated. A single-use grant is unavailable.</p>'
          : '') +
        (r.status === 'pending'
          ? '<div class="actions">' + (r.choices.length
            ? field('Scope', select('duration', choices, String(r.choices[0]))) +
              button('Approve', 'approve', r.id, 'primary')
            : '') +
            button('Deny', 'deny', r.id) + '</div>'
          : ''),
    );
}
function clientList(rows) {
  return head(
    'Clients',
    'OAuth registrations and per-server access.',
    link('+ Register client', 'register', undefined, 'btn primary'),
  ) +
    table(
      ['Client', 'Registration', 'Status', 'Granted resources', ''],
      rows.map(
        (c) => [
          link(c.name, 'client', c.id),
          c.managed ? 'Manual' : 'Client-managed',
          status(c.paused ? 'paused' : 'active'),
          c.resources.length,
          link('Details', 'client', c.id),
        ],
      ),
    );
}
function accessStatus(client, endpoint) {
  if (client.paused) return status('client paused');
  if (client.pausedResources.includes(endpoint)) return status('paused');
  return status(client.resources.includes(endpoint) ? 'granted' : 'ungranted');
}
function resourceActions(client, endpoint) {
  const paused = client.pausedResources.includes(endpoint);
  return button(paused ? 'Resume access' : 'Pause access', 'pause-resource', JSON.stringify([client.id, endpoint, !paused])) +
    (client.resources.includes(endpoint) ? button('Revoke access', 'revoke', JSON.stringify([client.id, endpoint])) : '');
}
function clientDetails(c, connections) {
  return head(
    c.name,
    'OAuth registration and granted resources.',
    c.managed ? link('Edit registration', 'registration', c.id, 'btn') : '',
  ) +
    card('Registration', facts([
      ['Client ID', code(c.id)], ['Redirect URIs', c.redirectUris.map(code).join('<br>')],
      ['Status', status(c.paused ? 'paused' : 'active')],
    ]) + '<div class="actions">' +
      button(c.paused ? 'Resume client' : 'Pause client', c.paused ? 'resume-client' : 'pause-client', c.id) +
      button('Delete client', 'delete-client', c.id) + '</div>') +
    card(
      'Server access',
      table(
        ['Server', 'Access', 'Actions'],
        connections.map(s => {
          const endpoint = resource(s.slug);
          return [link(s.name, 'server', s.slug), s.paused ? status('server paused') : accessStatus(c, endpoint), resourceActions(c, endpoint)];
        }),
      ),
    );
}
function registration(c) {
  return head(c ? 'Edit registration' : 'Register client', 'Use HTTPS or a loopback redirect URL.') +
    form(
      'registration',
      field('Client name', input('name', c?.name, 'required maxlength="200"')) +
        field(
          'Redirect URIs · one per line',
          '<textarea name="uris" rows="3" required>' + esc(c?.redirectUris.join('\n')) + '</textarea>',
        ),
      'Save registration',
    );
}
function account() {
  const verify = field('Current password', password('password')) + field('Current authenticator code', otp('code'));
  return head('Account', 'Manage operator credentials.', button('Sign out', 'logout')) + '<div class="grid">' +
    card(
      'Change password',
      form(
        'password',
        verify +
          field(
            'New password',
            input('newPassword', '', 'required type="password" minlength="12" autocomplete="new-password"'),
          ) + field('Confirm new password', password('repeat')),
        'Change password',
      ),
    ) +
    card(
      'Replace authenticator',
      '<div id="enrollment">' + form('totp-start', verify, 'Set up new authenticator') + '</div>',
    ) + '</div>';
}
function guest() {
  return '<main class="guest">' + brand +
    head('Operator sign in', 'Enter your password and current authenticator code.') +
    '<div id="feedback" role="alert"></div>' +
    form(
      'login',
      field('Password', input('password', '', 'type="password" required autofocus autocomplete="current-password"')) +
        field('Authenticator code', otp('code')),
      'Sign in',
    ) + '</main>';
}
async function render() {
  const turn = ++generation;
  draft = null;
  try {
    const [page, id] = path();
    session = await api('session');
    if (turn !== generation) return;
    if (!session.configured) {
      location.replace('/setup');
      return;
    }
    if (!session.authenticated) {
      app.innerHTML = guest();
      document.title = 'Sign in · MCP Hub';
      return;
    }
    let section = 'servers', content;
    if (['servers', 'add', 'edit', 'server', 'provider', 'activity'].includes(page)) {
      if (page === 'add') content = editor();
      else if (page === 'servers') {
        const [rows, clients] = await Promise.all([api('servers'), api('clients')]);
        content = servers(rows, clients);
      } else {
        const rows = await api('servers'), s = rows.find((row) => row.slug === id);
        if (turn !== generation) return;
        if (!s) throw new Error('Server not found.');
        if (page === 'edit') content = editor(s);
        if (page === 'server') {
          const [clients, activity] = await Promise.all([
            api('clients'),
            api('servers/' + encodeURIComponent(id) + '/activity'),
          ]);
          content = serverDetails(s, clients, activity);
        }
        if (page === 'activity') {
          const activity = await api('servers/' + encodeURIComponent(id) + '/activity');
          content = head(s.name + ' · Activity', 'Successful calls: ' + activity.successes) +
            table(
              ['Time (UTC)', 'Stage', 'Detail'],
              activity.events.map((e) => [esc(e.at), esc(e.stage), esc(e.detail)]),
            );
        }
        if (page === 'provider') {
          const p = s.providerStatus;
          if (!p) throw new Error('OAuth status unavailable. Reload the console.');
          content = head('Provider access', s.name, link('Server details', 'server', s.slug, 'btn')) +
            card('OAuth status', facts([
              ['Upstream', code(s.url)], ['Connection', status(s.state)],
              ['Registration', esc(s.oauth.mode)], ['Grant', esc(s.oauth.grant)],
              ['Access token', esc(p.state)],
              ['Expires (UTC)', p.expiresAt === null ? 'Unknown' : esc(new Date(p.expiresAt).toUTCString())],
              ['Refresh token', p.hasRefreshToken ? 'Present' : 'None'],
              ['Automatic renewal', p.automatic ? 'On demand while active' : 'No'],
            ]) +
            (p.warning ? '<p role="alert">' + esc(p.warning) + '</p>' : '') +
            (s.paused ? '<p>Server paused. Resume from Server details to allow traffic.</p>' : '') +
            '<div class="actions">' +
            (s.oauth.grant === 'authorization_code' ? button('Connect provider', 'provider', s.slug, 'primary') : '') +
            (s.oauth.mode === 'dcr' ? button('Re-register client', 'reregister', s.slug) : '') +
            button('Disconnect provider', 'disconnect', s.slug) + '</div>');
        }
      }
    } else if (['clients', 'client', 'register', 'registration'].includes(page)) {
      section = 'clients';
      const rows = await api('clients'), c = rows.find((row) => row.id === id);
      if ((page === 'client' || page === 'registration') && !c) throw new Error('Client not found.');
      content = page === 'clients' ? clientList(rows) : page === 'client' ? clientDetails(c, await api('servers')) : registration(c);
    } else if (page === 'approvals' || page === 'request') {
      section = 'approvals';
      content = page === 'approvals'
        ? approvals(await api('approvals'))
        : requestPage(await api('approvals/' + encodeURIComponent(id)));
    } else if (page === 'account') {
      section = 'account';
      content = account();
    } else throw new Error('Page not found.');
    if (turn !== generation) return;
    app.innerHTML = shell(section, content);
    document.title = app.querySelector('h1').textContent + ' · MCP Hub';
  } catch (e) {
    if (turn !== generation) return;
    app.innerHTML = shell(
      'servers',
      head('Page unavailable', e.message, link('Back to servers', 'servers', undefined, 'btn')),
    );
  }
}
function invalidateProbe() {
  draft.ticket = null;
  $('#probe').textContent = '';
  $('#publish').disabled = true;
  $('#policies').textContent = 'Test the connection to load the current tool catalog.';
}
document.addEventListener('input', (e) => {
  if (e.target.form?.dataset.form !== 'publish' || e.target.name.startsWith('tool:')) return;
  if (e.target.name === 'auth') $('#credentials').innerHTML = authFields(e.target.value, draft.server);
  invalidateProbe();
});
async function handleAction(b) {
  const kind = b.dataset.action, id = b.dataset.id;
  if (kind === 'copy') {
    await navigator.clipboard.writeText(resource(id));
    notice('Public URL copied');
    return;
  }
  if (kind === 'allow-all') {
    document.querySelectorAll('#policies select').forEach((el) => el.value = 'allow');
    return;
  }
  if (kind === 'test' || kind === 'finish-test') {
    const f = b.closest('form');
    if (!f.reportValidity()) return;
    const snapshot = JSON.stringify(connectionData(f));
    const ticket = draft.ticket;
    const thisDraft = draft;
    $('#probe').textContent = 'Connecting…';
    $('#publish').disabled = true;
    try {
      const result = kind === 'test'
        ? await api('servers/test', { editing: draft.server?.slug, connection: JSON.parse(snapshot) })
        : await api('servers/finish-test', { ticket });
      if (draft === thisDraft && snapshot === JSON.stringify(connectionData(f))) showProbe(result);
    } catch (e) {
      if (draft === thisDraft) {
        if (ticket && kind === 'finish-test') {
          $('#probe').innerHTML = button('Check authorization again', 'finish-test');
        } else $('#probe').textContent = 'Connection test failed.';
        throw e;
      }
    }
    return;
  }
  if (['provider', 'disconnect', 'reregister'].includes(kind)) {
    if (kind === 'disconnect' && !await confirmChoice('Pause this server and clear its OAuth session? Configured credentials and client permissions stay saved. Remote revocation is best effort.')) return;
    if (kind === 'reregister' && !await confirmChoice('Replace the provider registration and clear the old session? Access may require a new sign-in. Remote cleanup is best effort.')) return;
    const suffix = kind === 'provider' ? '' : '/' + kind;
    const { authorizationUrl, remoteError } = await api('servers/' + encodeURIComponent(id) + '/provider' + suffix, {});
    if (!authorizationUrl || remoteError) {
      await render();
      if (remoteError) feedback(new Error('Local settings updated. Remote revocation unavailable or incomplete. Review access at the provider.'));
      else notice(kind === 'disconnect' ? 'Provider disconnected.' : 'Client re-registered.');
      if (!authorizationUrl || !await confirmChoice('Remote revocation unavailable or incomplete. Continue to sign in with the new registration?')) return;
    }
    const target = new URL(authorizationUrl);
    if (target.protocol !== 'https:') throw new Error('Provider sign-in requires HTTPS.');
    location.assign(target.href);
    return;
  }
  if (kind === 'pause' || kind === 'resume') {
    if (kind === 'pause' && !await confirmChoice('Pause this server and close access to its tools?')) return;
    await api('servers/' + encodeURIComponent(id) + '/pause', { paused: kind === 'pause' });
  } else if (kind === 'delete-server') {
    if (!await confirmChoice('Delete this server, its connection settings and all client grants for it?')) return;
    await api('servers/' + encodeURIComponent(id) + '/delete', {});
    location.hash = href('servers');
    return;
  } else if (kind === 'delete-client') {
    if (!await confirmChoice('Delete this client and revoke all its access?')) return;
    await api('clients/delete', { id });
    location.hash = href('clients');
    return;
  } else if (kind === 'pause-client' || kind === 'resume-client') {
    await api('clients/pause', { id, paused: kind === 'pause-client' });
  } else if (kind === 'pause-resource') {
    const [client, endpoint, paused] = JSON.parse(id);
    await api('clients/pause', { id: client, resource: endpoint, paused });
  } else if (kind === 'revoke') {
    const [client, endpoint] = JSON.parse(id);
    if (!await confirmChoice('Revoke this client’s access to ' + endpoint + '?')) return;
    await api('clients/revoke', { id: client, resource: endpoint });
  } else if (kind === 'approve' || kind === 'deny') {
    const raw = $('[name=duration]')?.value;
    await api('approvals/' + encodeURIComponent(id), { action: kind, duration: raw === 'once' ? raw : Number(raw) });
  } else if (kind === 'logout') await api('logout', {});
  await render();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-action]');
  if (!b || b.disabled) return;
  b.disabled = true;
  try {
    await handleAction(b);
  } catch (error) {
    feedback(error);
  } finally {
    b.disabled = false;
  }
});
document.addEventListener('submit', async (e) => {
  const f = e.target;
  if (!f.dataset.form) return;
  e.preventDefault();
  const b = e.submitter;
  if (b) b.disabled = true;
  const data = Object.fromEntries(new FormData(f));
  try {
    switch (f.dataset.form) {
      case 'login':
        await api('login', data);
        break;
      case 'publish': {
        if (!draft?.ticket) throw new Error('Test the connection first.');
        const policies = Object.fromEntries(
          [...$('#policies').querySelectorAll('select')].map((el) => [el.name.slice(5), el.value]),
        );
        await api('servers/publish', { ticket: draft.ticket, policies });
        location.hash = href('server', data.slug);
        return;
      }
      case 'registration': {
        const [, id] = path();
        const metadata = {
          name: data.name,
          redirectUris: data.uris.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        };
        const saved = await api(id ? 'clients/update' : 'clients', { id, ...metadata });
        location.hash = href('client', saved.id);
        return;
      }
      case 'password':
        if (data.repeat !== data.newPassword) throw new Error('The new passwords do not match.');
        await api('account/password', { password: data.password, code: data.code, newPassword: data.newPassword });
        break;
      case 'totp-start': {
        const result = await api('account/totp/start', data);
        $('#enrollment').innerHTML = '<p>Add this setup key to your authenticator, then enter its current code.</p>' +
          code(result.secret) + form('totp-finish', field('New authenticator code', otp('code')), 'Verify and replace');
        return;
      }
      case 'totp-finish':
        await api('account/totp/finish', data);
        break;
    }
    await render();
  } catch (error) {
    feedback(error);
  } finally {
    if (b) b.disabled = false;
  }
});
window.addEventListener('hashchange', () => {
  render();
  scrollTo(0, 0);
});
render();
