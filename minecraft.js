// /mc: Minecraft servers on a Pterodactyl panel (Application API)
const { SlashCommandBuilder } = require('discord.js');
const { randomBytes } = require('node:crypto');

module.exports = ({ card, COLOR, saved, save, isMaster, isVpsAdmin, client, publish }) => {
  const env = process.env;
  const PANEL = (env.MC_URL || '').replace(/\/+$/, '');
  saved.mcSuspended ||= [];

  async function ptero(path, method = 'GET', body) {
    const res = await fetch(`${PANEL}/api/application${path}`, {
      method, headers: { Authorization: `Bearer ${env.MC_API_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 204) return {};
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.errors?.[0]?.detail || `Minecraft panel returned HTTP ${res.status}`);
    return data;
  }
  async function all(path) { // follows pages
    const out = [];
    for (let page = 1; ; page++) {
      const data = await ptero(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      out.push(...data.data.map(x => x.attributes));
      if (page >= (data.meta?.pagination?.total_pages || 1)) return out;
    }
  }
  const cache = new Map();
  async function cached(key, load) {
    const c = cache.get(key);
    if (c && Date.now() - c.at < 30_000) return c.data;
    const data = await load();
    cache.set(key, { at: Date.now(), data });
    return data;
  }
  const eggs = () => cached('eggs', async () => {
    const nests = (await all('/nests')).filter(n => /minecraft/i.test(n.name));
    return (await Promise.all(nests.map(n => all(`/nests/${n.id}/eggs?include=variables`)))).flat();
  });
  const servers = () => all('/servers');

  async function createAccount() {
    const used = (await all('/users')).map(u => Number(u.email.match(/^novauser-(\d+)@gmail\.com$/i)?.[1] || 0));
    const n = Math.max(Number(env.MC_EMAIL_START || 1) - 1, ...used) + 1;
    const account = { username: `novauser-${n}`, email: `novauser-${n}@gmail.com`, password: `${randomBytes(9).toString('hex')}Aa1` };
    const res = await ptero('/users', 'POST', { ...account, first_name: 'Nova', last_name: `User ${n}` });
    return { ...account, id: res.attributes.id };
  }

  async function prepare(o) { // checked before an account is created
    const egg = (await eggs()).find(e => e.id === o.getInteger('software'));
    if (!egg) throw new Error('Choose the server type from the list.');
    const port = (await all(`/nodes/${o.getInteger('node')}/allocations`)).find(a => !a.assigned);
    if (!port) throw new Error('This node has no free ports. Add allocations in the panel.');
    const ram = o.getInteger('ram') ?? 2048, cpu = o.getInteger('cpu') ?? 100, disk = o.getInteger('disk') ?? 5120;
    if (ram < 512 || disk < 1024 || cpu < 0) throw new Error('RAM must be at least 512 MB and disk at least 1024 MB.');
    const environment = Object.fromEntries((egg.relationships?.variables?.data || [])
      .map(v => [v.attributes.env_variable, v.attributes.default_value ?? '']));
    const version = o.getString('version');
    if (version) for (const k of Object.keys(environment)) if (/^(MINECRAFT|MC|VANILLA)_VERSION$/.test(k)) environment[k] = version;
    return { egg, port, ram, cpu, disk, environment };
  }

  async function provision(o, userId, account) {
    const p = await prepare(o);
    const server = (await ptero('/servers', 'POST', {
      name: o.getString('name'), user: userId, egg: p.egg.id, docker_image: p.egg.docker_image, startup: p.egg.startup,
      environment: p.environment, limits: { memory: p.ram, swap: 0, disk: p.disk, io: 500, cpu: p.cpu },
      feature_limits: { databases: 1, allocations: 1, backups: 1 }, allocation: { default: p.port.id }, start_on_completion: true,
    })).attributes;
    const member = o.getUser('member');
    (saved.mcOwner ||= {})[server.id] = member.id;
    const days = o.getInteger('days');
    if (days > 0) (saved.mcExpiry ||= {})[server.id] = Date.now() + days * 86_400_000;
    save();
    const dm = card('⛏️ Your Minecraft server is ready', `Hello ${member.username}, your server is being installed. It will be online in a few minutes.`, COLOR.ok)
      .addFields(
        { name: 'Server', value: server.name, inline: true },
        { name: 'Plan', value: `${p.ram} MB RAM · ${p.cpu}% CPU · ${p.disk} MB disk`, inline: true },
        { name: 'Server Address', value: `\`${p.port.alias || p.port.ip}:${p.port.port}\`` },
        { name: 'Panel', value: PANEL },
        ...(account ? [{ name: 'Email', value: `\`${account.email}\``, inline: true },
          { name: 'Password', value: `||\`${account.password}\`||`, inline: true }] : []));
    let extra = [];
    try { await member.send({ embeds: [dm] }); } catch { extra = [dm]; }
    return { text: `**${server.name}** (#${server.id}) was created.\n${extra.length ? 'The user could not be messaged. Forward the details below.' : 'Details were sent by DM.'}`, extra };
  }

  const setSuspended = (id, on) => ptero(`/servers/${id}/${on ? 'suspend' : 'unsuspend'}`, 'POST');

  const handlers = {
    async newuser(o) {
      await prepare(o);
      const account = await createAccount();
      try { return await provision(o, account.id, account); } catch (e) {
        throw new Error(`${e.message}\nThe account was created: ${account.email} / ||${account.password}||\nRetry with /mc create.`);
      }
    },
    async create(o) {
      const email = o.getString('email').trim().toLowerCase();
      const found = (await all(`/users?filter[email]=${encodeURIComponent(email)}`)).find(u => u.email.toLowerCase() === email);
      if (!found) throw new Error('No Minecraft panel account has this email. Use /mc newuser.');
      return provision(o, found.id);
    },
    async list(o) {
      const q = (o.getString('search') || '').toLowerCase();
      return (await servers()).filter(s => s.name.toLowerCase().includes(q))
        .map(s => `${s.suspended ? '🔴' : '🟢'} **#${s.id} ${s.name}** · ${s.limits.memory} MB${s.suspended ? ' · suspended' : ''}`).join('\n') || 'No servers found.';
    },
    async nodes() {
      return (await all('/nodes')).map(n => `**${n.name}** · ${n.memory} MB RAM · ${n.disk} MB disk${n.maintenance_mode ? ' · maintenance' : ''}`).join('\n') || 'No nodes found.';
    },
    async suspend(o) { await setSuspended(o.getInteger('server'), true); return `Server #${o.getInteger('server')} has been suspended.`; },
    async unsuspend(o) { await setSuspended(o.getInteger('server'), false); return `Server #${o.getInteger('server')} has been unsuspended.`; },
    async delete(o) {
      const id = o.getInteger('server');
      const s = (await servers()).find(x => x.id === id);
      if (!s) throw new Error('Server not found.');
      if (o.getString('confirm') !== s.name) throw new Error(`Type the server name exactly to confirm: ${s.name}`);
      await ptero(`/servers/${id}`, 'DELETE');
      return `Server **${s.name}** (#${id}) was permanently deleted.`;
    },
    async suspendall(o) {
      const list = (await servers()).filter(s => !s.suspended);
      if (!o.getBoolean('confirm')) return `**Preview:** ${list.length} servers would be suspended. Run again with confirm: True.`;
      let done = 0;
      for (const s of list) {
        await setSuspended(s.id, true).then(() => { saved.mcSuspended.push(s.id); done++; save(); }).catch(() => {});
      }
      return `Suspended ${done} of ${list.length}. Restore them with /mc unsuspendall.`;
    },
    async unsuspendall() {
      const ids = [...new Set(saved.mcSuspended)], left = [];
      for (const id of ids) await setSuspended(id, false).catch(() => left.push(id));
      saved.mcSuspended = left;
      save();
      return `Restored ${ids.length - left.length} of ${ids.length}.`;
    },
  };

  const opt = (name, desc, required = true) => o => o.setName(name).setDescription(desc).setRequired(required);
  const pick = (name, desc) => o => opt(name, desc)(o).setAutocomplete(true);
  const sizes = s => s.addStringOption(opt('version', 'Minecraft version (default latest)', false))
    .addIntegerOption(opt('ram', 'RAM in MB (default 2048)', false))
    .addIntegerOption(opt('cpu', 'CPU percent, 100 = one core', false))
    .addIntegerOption(opt('disk', 'Disk in MB (default 5120)', false))
    .addIntegerOption(opt('days', 'Validity in days (empty = no expiry)', false));
  const target = s => s.addIntegerOption(pick('node', 'Node')).addIntegerOption(pick('software', 'Server type'))
    .addStringOption(opt('name', 'Server name'));
  const command = new SlashCommandBuilder().setName('mc').setDescription('Minecraft server management')
    .addSubcommand(s => sizes(target(s.setName('newuser').setDescription('New account and Minecraft server').addUserOption(opt('member', 'Discord user')))))
    .addSubcommand(s => sizes(target(s.setName('create').setDescription('Server for an existing account')
      .addUserOption(opt('member', 'Discord user')).addStringOption(opt('email', 'Panel account email')))))
    .addSubcommand(s => s.setName('list').setDescription('List Minecraft servers').addStringOption(opt('search', 'Server name', false)))
    .addSubcommand(s => s.setName('nodes').setDescription('List Minecraft nodes'))
    .addSubcommand(s => s.setName('suspend').setDescription('Suspend a server').addIntegerOption(pick('server', 'Server')))
    .addSubcommand(s => s.setName('unsuspend').setDescription('Unsuspend a server').addIntegerOption(pick('server', 'Server')))
    .addSubcommand(s => s.setName('delete').setDescription('Permanently delete a server').addIntegerOption(pick('server', 'Server'))
      .addStringOption(opt('confirm', 'Type the server name')))
    .addSubcommand(s => s.setName('suspendall').setDescription('Suspend all servers for maintenance').addBooleanOption(opt('confirm', 'True to run', false)))
    .addSubcommand(s => s.setName('unsuspendall').setDescription('Restore servers suspended by suspendall'));

  const extra = require('./mcextra')({ card, COLOR, saved, save, client, publish, ptero, all, servers, createAccount, provision });
  extra.addCommands(command, opt, pick);
  Object.assign(handlers, extra.handlers);

  const allowed = (id, sub) => isMaster(id) || (isVpsAdmin(id) && ['newuser', 'create'].includes(sub));

  async function autocomplete(i) {
    if (!isMaster(i.user.id) && !isVpsAdmin(i.user.id)) return i.respond([]);
    const { name, value } = i.options.getFocused(true);
    if (name === 'plugin') return i.respond(await extra.searchPlugins(value));
    const source = name === 'node' ? await cached('nodes', () => all('/nodes'))
      : name === 'software' ? await eggs() : await cached('servers', servers);
    const q = String(value).toLowerCase();
    await i.respond(source.filter(x => x.name.toLowerCase().includes(q)).slice(0, 25)
      .map(x => ({ value: x.id, name: (name === 'server' ? `#${x.id} ${x.name}` : x.name).slice(0, 100) })));
  }

  async function interaction(i) {
    // the normal /redeem command also takes Minecraft codes (MC-...)
    if (i.commandName === 'redeem' && i.isChatInputCommand?.() && /^\s*MC-/i.test(i.options.getString('code'))) { await extra.redeem(i); return true; }
    if (i.commandName !== 'mc') return false;
    if (i.isAutocomplete?.()) { await autocomplete(i); return true; }
    if (!i.isChatInputCommand()) return false;
    const sub = i.options.getSubcommand();
    const reply = (title, text, color) => ({ embeds: [card(title, text.slice(0, 4000), color)] });
    if (!allowed(i.user.id, sub)) { await i.reply({ ...reply('Access Denied', 'You are not authorized to use this command.', COLOR.error), flags: 64 }); return true; }
    if (!PANEL || !env.MC_API_KEY) { await i.reply({ ...reply('Not Configured', 'Set MC_URL and MC_API_KEY in the bot settings.', COLOR.error), flags: 64 }); return true; }
    await i.deferReply(sub === 'createcode' ? { flags: 64 } : {});
    try {
      const out = await handlers[sub](i.options);
      const { text, extra = [] } = typeof out === 'string' ? { text: out } : out;
      await i.editReply(reply(`Minecraft · ${sub}`, text, COLOR.ok));
      if (extra.length) await i.followUp({ embeds: extra, flags: 64 });
    } catch (e) {
      console.error('MC:', sub, e.message.split('\n')[0]);
      await i.deleteReply().catch(() => {});
      await i.followUp({ ...reply('Request Failed', e.message, COLOR.error), flags: 64 });
    }
    return true;
  }

  return { command, interaction, start: extra.start };
};
