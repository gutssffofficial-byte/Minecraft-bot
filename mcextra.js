// Extra /mc features: upgrade, codes, giveaway, expiry, idle suspend, plugins, live nodes
const net = require('node:net');
const { randomBytes } = require('node:crypto');
const HOUR = 3_600_000, DAY = 24 * HOUR;

// Minecraft status ping, returns the number of players or null
function players(host, port) {
  const varint = n => { const b = []; do { const t = n & 127; n >>>= 7; b.push(n ? t | 128 : t); } while (n); return Buffer.from(b); };
  return new Promise(resolve => {
    const s = net.connect(port, host);
    let buf = '';
    const done = v => { s.destroy(); resolve(v); };
    s.setTimeout(5000, () => done(null));
    s.on('error', () => done(null));
    s.on('close', () => resolve(null));
    s.on('connect', () => {
      const h = Buffer.from(host);
      const hs = Buffer.concat([varint(0), varint(767), varint(h.length), h, Buffer.from([port >> 8, port & 255]), varint(1)]);
      s.write(Buffer.concat([varint(hs.length), hs, Buffer.from([1, 0])]));
    });
    s.on('data', d => {
      buf += d;
      const m = buf.match(/"online"\s*:\s*(\d+)/);
      if (m) done(Number(m[1])); else if (buf.length > 200_000) done(null);
    });
  });
}

module.exports = x => {
  const { card, COLOR, saved, save, client, publish, ptero, all, servers, createAccount, provision } = x;
  const env = process.env;
  for (const k of ['mcCodes', 'mcOwner', 'mcExpiry', 'mcEmpty', 'mcReminded', 'mcAccounts']) saved[k] ||= {};
  saved.mcExempt ||= [];
  const ROLE = env.BLOCKED_ROLE_ID || '1553365487889547304';
  const stamp = t => `<t:${Math.floor(t / 1000)}:R>`;
  const find = async id => {
    const s = (await servers()).find(v => v.id === id);
    if (!s) throw new Error('Server not found.');
    return s;
  };
  const suspend = (id, on) => ptero(`/servers/${id}/${on ? 'suspend' : 'unsuspend'}`, 'POST');

  function makeCode(o, max, hours) {
    if (max < 1 || hours < 1) throw new Error('Uses and hours must be at least 1.');
    const code = `MC-${randomBytes(4).toString('hex').toUpperCase()}`;
    const c = { plan: o.getString('name'), max, until: Date.now() + hours * HOUR, used: [] };
    for (const k of ['node', 'software', 'ram', 'cpu', 'disk', 'days']) c[k] = o.getInteger(k);
    saved.mcCodes[code] = c;
    if (!save()) throw new Error('limits.json is not writable, the code was not saved.');
    return code;
  }
  const dropMessage = (code, c, status) => ({
    content: '', allowedMentions: { parse: [] },
    embeds: [card('🎁 NovaNodes Minecraft Giveaway', status ? `${status}\n\n~~\`${code}\`~~`
      : `**The first eligible member to claim wins a Minecraft server.**\n## \`${code}\`\nClaim it with \`/redeem\``, status ? COLOR.warn : COLOR.info)
      .addFields({ name: 'Plan', value: c.plan, inline: true },
        { name: 'Specifications', value: `${c.ram ?? 2048} MB RAM · ${c.cpu ?? 100}% CPU`, inline: true },
        { name: 'Code expires', value: stamp(c.until), inline: true },
        { name: 'Eligibility', value: `Not open to members with <@&${ROLE}>`, inline: true })],
  });
  async function editDrop(code, c, status) {
    if (!c.drop) return;
    try {
      const channel = await client.channels.fetch(c.drop.channel);
      await (await channel.messages.fetch(c.drop.message)).edit(dropMessage(code, c, status));
    } catch (e) { console.error('MC drop:', e.message); }
  }

  async function redeem(i) {
    await i.deferReply();
    const code = i.options.getString('code').trim().toUpperCase(), c = saved.mcCodes[code], uid = i.user.id;
    const say = (title, text, color) => i.editReply({ embeds: [card(title, text, color)] });
    const roles = i.member?.roles;
    const fail = !c ? 'Invalid code.' : c.until < Date.now() ? 'This code has expired.'
      : c.drop && (!roles || (roles.cache ? roles.cache.has(ROLE) : roles.includes(ROLE))) ? 'You are not eligible for this giveaway.'
      : c.used.includes(uid) ? 'You have already used this code.' : c.used.length >= c.max ? 'This code is fully used.' : null;
    if (fail) return say('Redeem Failed', fail, COLOR.error);
    c.used.push(uid); save(); // reserve before waiting
    try {
      await say('⏳ Creating your Minecraft server', 'This takes a moment...', COLOR.info);
      await editDrop(code, c, `## ⏳ Being claimed by ${i.user}...`);
      let userId = saved.mcAccounts[uid], account;
      if (!userId) { account = await createAccount(); userId = saved.mcAccounts[uid] = account.id; save(); }
      const name = c.drop ? 'Novanodes-giveaway-winner' : `nova-${uid.slice(-6)}`;
      const opts = { getInteger: k => c[k] ?? null, getString: k => (k === 'name' ? name : null), getUser: () => i.user };
      const out = await provision(opts, userId, account);
      await say('✅ Minecraft Server Ready', `${i.user} claimed **${c.plan}**.\n${out.text}`, COLOR.ok);
      if (out.extra.length) await i.followUp({ embeds: out.extra, flags: 64 });
      await editDrop(code, c, `## ✅ This code has been redeemed by ${i.user}`);
    } catch (e) {
      c.used = c.used.filter(u => u !== uid); save();
      console.error('MC redeem:', e.message);
      await editDrop(code, c);
      await say('Redeem Failed', 'The server could not be created. Please contact staff.', COLOR.error);
    }
  }

  const handlers = {
    async upgrade(o) {
      const s = await find(o.getInteger('server'));
      const limits = { ...s.limits };
      for (const [opt, key] of [['ram', 'memory'], ['cpu', 'cpu'], ['disk', 'disk']]) limits[key] = o.getInteger(opt) ?? limits[key];
      await ptero(`/servers/${s.id}/build`, 'PATCH', {
        allocation: s.allocation, memory: limits.memory, swap: limits.swap, disk: limits.disk, io: limits.io, cpu: limits.cpu,
        feature_limits: s.feature_limits,
      });
      return `**${s.name}** is now ${limits.memory} MB RAM · ${limits.cpu}% CPU · ${limits.disk} MB disk.\nRestart the server to apply it.`;
    },
    async createcode(o) {
      const code = makeCode(o, o.getInteger('uses'), o.getInteger('hours'));
      return `Code: \`${code}\` (expires ${stamp(saved.mcCodes[code].until)})\nMembers claim it with \`/redeem\`.`;
    },
    async codedrop(o) {
      const channel = await client.channels.fetch(o.getChannel('channel').id);
      const code = makeCode(o, 1, o.getInteger('hours') ?? 24);
      const c = saved.mcCodes[code];
      c.drop = { channel: channel.id }; // set first, so the role rule applies at once
      c.drop.message = (await channel.send(dropMessage(code, c))).id;
      save();
      return `Giveaway code dropped in <#${channel.id}>.`;
    },
    async deletecode(o) {
      const code = o.getString('code').trim().toUpperCase();
      if (!saved.mcCodes[code]) throw new Error('Code not found.');
      delete saved.mcCodes[code]; save();
      return `Code \`${code}\` deleted.`;
    },
    async renew(o) {
      const s = await find(o.getInteger('server')), days = o.getInteger('days');
      if (days < 1) throw new Error('Days must be at least 1.');
      saved.mcExpiry[s.id] = Math.max(Date.now(), saved.mcExpiry[s.id] || 0) + days * DAY;
      delete saved.mcReminded[s.id];
      if (s.suspended) await suspend(s.id, false);
      save();
      return `**${s.name}** renewed. It now expires ${stamp(saved.mcExpiry[s.id])}.`;
    },
    async expiry() {
      const list = await servers();
      return list.filter(s => saved.mcExpiry[s.id]).sort((a, b) => saved.mcExpiry[a.id] - saved.mcExpiry[b.id])
        .map(s => `**#${s.id} ${s.name}** · ${stamp(saved.mcExpiry[s.id])}`).join('\n') || 'No servers have an expiry date.';
    },
    async idle(o) {
      saved.mcIdleHours = Math.max(0, o.getInteger('hours'));
      saved.mcEmpty = {}; save();
      return saved.mcIdleHours ? `Servers with no players for **${saved.mcIdleHours} hours** will be suspended.` : 'Idle suspend is off.';
    },
    async exempt(o) {
      const id = o.getInteger('server'), on = !saved.mcExempt.includes(id);
      saved.mcExempt = on ? [...saved.mcExempt, id] : saved.mcExempt.filter(v => v !== id);
      save();
      return `Server #${id} is ${on ? 'now' : 'no longer'} exempt from idle suspend.`;
    },
    async plugin(o) {
      if (!env.MC_CLIENT_KEY) throw new Error('Set MC_CLIENT_KEY in the bot settings (a ptlc_ key of a panel admin).');
      const s = await find(o.getInteger('server')), slug = o.getString('plugin');
      const res = await fetch(`https://api.modrinth.com/v2/project/${encodeURIComponent(slug)}/version?loaders=${encodeURIComponent('["paper","spigot","bukkit"]')}`,
        { headers: { 'User-Agent': 'NovaNodes-bot' }, signal: AbortSignal.timeout(15_000) });
      const file = res.ok && (await res.json())[0]?.files?.[0];
      if (!file) throw new Error('No Paper or Spigot download was found for this plugin.');
      const api = (path, body) => fetch(`${env.MC_URL.replace(/\/+$/, '')}/api/client/servers/${s.identifier}/files/${path}`, {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
        headers: { Authorization: `Bearer ${env.MC_CLIENT_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      });
      await api('create-folder', { root: '/', name: 'plugins' }); // fails harmlessly if it exists
      const pull = await api('pull', { url: file.url, directory: '/plugins' });
      if (!pull.ok) throw new Error(`The panel refused the download (HTTP ${pull.status}).`);
      return `**${file.filename}** is downloading to **${s.name}**. Restart the server in a minute.`;
    },
    async livestatus(o) {
      saved.mcStatus = { channel: o.getChannel('channel').id }; save();
      await updateStatus();
      return `Live node status is shown in <#${saved.mcStatus.channel}>.`;
    },
  };

  async function searchPlugins(q) {
    const res = await fetch(`https://api.modrinth.com/v2/search?limit=20&query=${encodeURIComponent(q)}&facets=${encodeURIComponent('[["project_type:plugin"]]')}`,
      { headers: { 'User-Agent': 'NovaNodes-bot' }, signal: AbortSignal.timeout(2500) });
    return (await res.json()).hits.map(h => ({ name: h.title.slice(0, 100), value: h.slug }));
  }

  async function updateStatus() {
    if (!saved.mcStatus) return;
    try {
      const [nodes, list] = [await all('/nodes'), await servers()];
      const lines = await Promise.all(nodes.map(async n => {
        // wings answers 401 without a token, which means it is running
        const up = await fetch(`${n.scheme}://${n.fqdn}:${n.daemon_listen}/api/system`, { signal: AbortSignal.timeout(8000) })
          .then(r => r.status === 401 || r.ok, () => false);
        return `${up ? '🟢' : '🔴'} **${n.name}** · ${up ? 'online' : 'offline'} · ${list.filter(s => s.node === n.id).length} servers`;
      }));
      const embed = card('🌐 Minecraft Node Status', `${lines.join('\n') || 'No nodes.'}\n\nUpdated ${stamp(Date.now())}`);
      const channel = await client.channels.fetch(saved.mcStatus.channel);
      const old = saved.mcStatus.message && await channel.messages.fetch(saved.mcStatus.message).catch(() => null);
      if (old) await old.edit({ embeds: [embed] });
      else { saved.mcStatus.message = (await channel.send({ embeds: [embed] })).id; save(); }
    } catch (e) { console.error('MC status:', e.message); }
  }

  async function checkServers() {
    const list = await all('/servers?include=allocations');
    const nodes = await all('/nodes');
    for (const s of list) {
      if (s.suspended) { delete saved.mcEmpty[s.id]; continue; }
      const now = Date.now(), end = saved.mcExpiry[s.id], owner = saved.mcOwner[s.id] ? `<@${saved.mcOwner[s.id]}> ` : '';
      if (end && end <= now) {
        await suspend(s.id, true);
        await publish(card('Server Expired', `${owner}**${s.name}** (#${s.id}) has expired and was suspended. Staff can use \`/mc renew\`.`, COLOR.warn));
        continue;
      }
      if (end && end - now < DAY && !saved.mcReminded[s.id]) {
        saved.mcReminded[s.id] = true;
        await publish(card('Expiry Reminder', `${owner}**${s.name}** (#${s.id}) expires ${stamp(end)}.`, COLOR.warn));
      }
      if (!saved.mcIdleHours || saved.mcExempt.includes(s.id)) continue;
      const port = s.relationships?.allocations?.data.map(a => a.attributes).find(a => a.id === s.allocation);
      if (!port) continue;
      const local = /^(0\.0\.0\.0|127\.)/.test(port.ip);
      const count = await players(port.alias || (local ? nodes.find(n => n.id === s.node)?.fqdn : port.ip), port.port);
      if (count !== 0) { delete saved.mcEmpty[s.id]; continue; } // players online, or no answer
      saved.mcEmpty[s.id] ||= now;
      if (now - saved.mcEmpty[s.id] >= saved.mcIdleHours * HOUR) {
        await suspend(s.id, true);
        delete saved.mcEmpty[s.id];
        await publish(card('Empty Server Suspended', `${owner}**${s.name}** (#${s.id}) had no players for ${saved.mcIdleHours} hours.`, COLOR.warn));
      }
    }
    save();
  }

  function start() {
    if (!env.MC_URL || !env.MC_API_KEY) return;
    updateStatus();
    setInterval(updateStatus, 60_000);
    setInterval(() => checkServers().catch(e => console.error('MC check:', e.message)), 10 * 60_000);
  }

  function addCommands(command, opt, pick) {
    const spec = s => s.addIntegerOption(opt('ram', 'RAM in MB', false)).addIntegerOption(opt('cpu', 'CPU percent', false))
      .addIntegerOption(opt('disk', 'Disk in MB', false));
    const sub = (name, desc, build = s => s) => command.addSubcommand(s => build(s.setName(name).setDescription(desc)));
    const server = s => s.addIntegerOption(pick('server', 'Server'));
    const channel = o => o.setName('channel').setDescription('Channel').setRequired(true);
    const plan = s => s.addIntegerOption(pick('node', 'Node')).addIntegerOption(pick('software', 'Server type'));
    sub('upgrade', 'Change RAM, CPU or disk', s => spec(server(s)));
    sub('createcode', 'Create a Minecraft redeem code', s => spec(plan(s.addStringOption(opt('name', 'Plan name')))
      .addIntegerOption(opt('uses', 'How many users')).addIntegerOption(opt('hours', 'Code expires after hours')))
      .addIntegerOption(opt('days', 'Server validity in days', false)));
    sub('codedrop', 'Drop a one-time giveaway code', s => spec(plan(s.addChannelOption(channel).addStringOption(opt('name', 'Plan name'))))
      .addIntegerOption(opt('hours', 'Code expires after hours', false)).addIntegerOption(opt('days', 'Server validity in days', false)));
    sub('deletecode', 'Delete a redeem code', s => s.addStringOption(opt('code', 'Code')));
    sub('renew', 'Add days to a server', s => server(s).addIntegerOption(opt('days', 'Days to add')));
    sub('expiry', 'Show expiry dates');
    sub('idle', 'Suspend servers with no players', s => s.addIntegerOption(opt('hours', 'Hours empty, 0 = off')));
    sub('exempt', 'Protect a server from idle suspend (run again to undo)', server);
    sub('plugin', 'Install a plugin from Modrinth', s => server(s).addStringOption(pick('plugin', 'Plugin name')));
    sub('livestatus', 'Post a live node status board', s => s.addChannelOption(channel));
  }

  return { handlers, addCommands, redeem, searchPlugins, start };
};
