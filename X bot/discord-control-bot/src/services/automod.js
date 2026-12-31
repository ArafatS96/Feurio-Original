import { check, button, row, isId, logError, UserError } from '../common.js';
import { canManage } from '../discord/access.js';
import { values } from '../commands.js';
import { rules, limits, selectRules, payload } from './automod-rules.js';

const pathFor = guild => '/guilds/' + guild + '/auto-moderation/rules';
const nameOf = rule => payload(rule).name;
const owned = (item,rule,me) => item.creator_id === me && item.name === nameOf(rule)
  && item.trigger_type === rule.type && item.event_type === payload(rule).event_type;

// Never overwrite rules, even if an admin customized their actions or paused them.
export function plan(existing, selection, me) {
  const available = new Map(limits);
  for (const item of existing) {
    const t = item.trigger_type;
    if (available.has(t)) available.set(t,available.get(t)-1);
  }
  return selection.map(rule => {
    const same = existing.find(item => item.name === nameOf(rule));
    let skip;
    if (same) {
      skip = owned(same,rule,me) ? (same.enabled ? 'on' : 'paused') : 'name in use';
    } else if (available.get(rule.type) <= 0) {
      skip = 'no free slot';
    } else if (rule.type === 1 && existing.some(item => item.trigger_type === 1 &&
        Object.entries(rule.metadata).every(([key,terms]) =>
          terms.every(term => item.trigger_metadata?.[key]?.includes(term))))) {
      skip = 'similar filter exists';
    } else {
      available.set(rule.type,available.get(rule.type)-1);
    }
    return {rule,skip};
  });
}

function describe(error) {
  if (error.status === 403) return 'Give X Bot Manage Server permission here.';
  if (error.status === 429) return 'Discord rate limit. Try again later.';
  if (error.status === 404) return 'Server or rule unavailable.';
  if (error.status === 400) return 'Discord rejected the rule. Check available slots and filter support.';
  return 'Could not verify the result. Check /automod status before retrying.';
}

export class AutoMod {
  pending = new Map();
  busy = new Set();
  guilds = new Set();
  constructor(api, home) { this.api = api; this.home = home; }

  // Cached summaries contain counts only. Never cache the home server total.
  summaries = new Map();

  observe(event, data) {
    if (event === 'READY') {
      this.guilds = new Set(data.guilds.map(g=>g.id).filter(isId));
      this.summaries.clear();
    }
    if (event === 'GUILD_CREATE' && isId(data.id)) this.guilds.add(data.id);
    if (event === 'GUILD_DELETE' && !data.unavailable) this.guilds.delete(data.id);
    if (event === 'GUILD_CREATE' || event === 'GUILD_DELETE') this.summaries.delete(data.id);
  }

  async read(guild) {
    const list = await this.api.send('GET',pathFor(guild));
    check(Array.isArray(list) && list.every(r=>r?.guild_id===guild && isId(r.id)
      && isId(r.creator_id) && typeof r.enabled === 'boolean' && Number.isInteger(r.trigger_type)
      && Number.isInteger(r.event_type) && typeof r.name === 'string')
      && new Set(list.map(r=>r.id)).size===list.length,
      'Cannot verify this server’s rules. No changes made.');
    return list;
  }

  // Do not let a slow or inaccessible installation block home server commands.
  async progress(me, local) {
    const count = list => {
      const mine = list.filter(r=>r.creator_id===me);
      return {total:mine.length, on:mine.filter(r=>r.enabled).length};
    };
    let {total,on}=count(local);
    let checked=1, cached=false;
    const others=[...this.guilds].filter(g=>g!==this.home);
    const deadline=Date.now()+15000;
    for (const guild of others) {
      const prev=this.summaries.get(guild);
      if (this.busy.has(guild)) continue;
      if (prev?.me===me && prev.until>Date.now()) {
        total+=prev.total;
        on+=prev.on;
        checked++;
        cached=true;
        continue;
      }
      const remaining=deadline-Date.now();
      if (remaining<=0) continue;
      let timer;
      const marker={};
      this.summaries.set(guild,marker);
      try {
        const list=await Promise.race([this.read(guild), new Promise(resolve=>{
          timer=setTimeout(()=>resolve(null), remaining);
        })]);
        if (!list || this.summaries.get(guild)!==marker || this.busy.has(guild)) continue;
        const stats=count(list);
        this.summaries.set(guild,{...stats,me,until:Date.now()+60000});
        total+=stats.total;
        on+=stats.on;
        checked++;
      } catch {
        // Show a partial count. Failed reads are never reused as zero.
      } finally {
        clearTimeout(timer);
        if(this.summaries.get(guild)===marker) this.summaries.delete(guild);
      }
    }
    return [
      '**Uses AutoMod • estimated progress**',
      'Rules created by X Bot: '+total+' / 100 · Enabled: '+on,
      'Servers checked: '+checked+' / '+(others.length+1)+'.',
      checked<=others.length ? 'Partial count. Check bot permissions or retry later.' : '',
      cached ? 'Other server counts may be cached for up to 60s.' : '',
      'Discord determines eligibility and awards the badge.'
    ].filter(Boolean).join('\n');
  }

  sweep(now = Date.now()) {
    for (const [key, item] of this.pending) if (item.until <= now) this.pending.delete(key);
  }

  async handle(i, me) {
    const guild = i.guild_id;
    check(isId(guild) && isId(i.member?.user?.id) && !i.member.user.bot && canManage(i),
      'Use this in a server where you have Manage Server permission.');
    check(isId(me), 'Bot is starting. Try again shortly.');
    if (i.app_permissions != null) {
      check((BigInt(i.app_permissions) & 40n) !== 0n, 'Give X Bot Manage Server permission here.');
    }
    check(!this.busy.has(guild),'AutoMod is busy in this server. Try again shortly.');
    this.busy.add(guild);
    try {
      this.sweep();
      const path = pathFor(guild);
      const sub = i.data.options?.[0];
      const args = values(sub?.options);
      let selected;
      if (i.type === 3) {
        const [,action,key] = i.data.custom_id.split(':');
        const p = this.pending.get(key);
        check(p && p.guild === guild && p.user === i.member.user.id,
          'This preview expired or belongs to someone else. Run /automod setup.');
        this.pending.delete(key);
        if (action === 'cancel') return 'Setup cancelled. No rules changed.';
        check(action === 'apply','Use the latest AutoMod preview.');
        selected = p.rules;
      }
      const list = await this.read(guild);
      if (selected) {
        this.summaries.delete(guild);
        return await this.apply(guild,plan(list,selected,me),me,new Set(list.map(r=>r.id)));
      }
      if (sub?.name === 'status') {
        const mine = list.filter(r=>r.creator_id === me);
        const status = rules.map(rule => {
          const [{skip}] = plan(list,[rule],me);
          return '• ' + rule.label + ' — ' + (skip || 'available');
        });
        return ['**AutoMod • this server**',
          'X Bot created ' + mine.length + ' rules here. Enabled: ' + mine.filter(r=>r.enabled).length + '.',
          'All creators combined: ' + list.length + ' rules.', ...status,
          'Use /automod setup to preview. Use /automod toggle to pause or enable a rule.',
          ...(guild === this.home ? ['',await this.progress(me,list)] : [])].join('\n');
      }
      if (sub?.name === 'toggle') {
        const rule = rules.find(r => r.id === args.rule);
        check(rule && typeof args.enabled === 'boolean','Choose a rule and its enabled state.');
        const found = list.filter(r => owned(r,rule,me));
        check(found.length === 1, 'Could not identify a unique X Bot rule. Check Server Settings → AutoMod.');
        const item = found[0];
        if (item.enabled !== args.enabled) {
          this.summaries.delete(guild);
          const saved = await this.api.send('PATCH',path+'/'+item.id,{enabled:args.enabled});
          check(saved?.id === item.id && saved.guild_id===guild && owned(saved,rule,me)
            && saved.enabled === args.enabled,
            'Change unconfirmed. Check /automod status.');
        }
        return rule.label + (args.enabled ? ' is enabled.' : ' is paused.');
      }
      check(sub?.name === 'setup' && isId(i.id),'Use /automod setup or /automod status.');
      const requested = selectRules(args.pack);
      check(requested.length,'Choose a valid rule or pack.');
      const preview = plan(list,requested,me);
      const additions = preview.filter(entry => !entry.skip).map(entry => entry.rule);
      const lines = preview.map(({rule,skip}) => skip
        ? '• ' + rule.label + ' — skipped (' + skip + ')'
        : '• **' + rule.label + '** — ' + rule.detail);
      if (!additions.length) return ['**No new rules to add**',...lines,'Existing rules are unchanged.'].join('\n');
      this.pending.set(i.id,{guild,user:i.member.user.id,until:Date.now()+300000,rules:additions});
      return {
        content:['**AutoMod preview • this server only**',
          'New message filters block matching posts. Existing settings stay unchanged.',
          ...lines,'Confirm within 5 minutes. Adjust exemptions in Server Settings → AutoMod.'].join('\n'),
        components:[row(button('am:apply:'+i.id,'Enable '+additions.length+' rule'+(additions.length===1?'':'s'),3),
          button('am:cancel:'+i.id,'Cancel'))]
      };
    } catch (error) {
      if (error instanceof UserError) throw error;
      logError('AutoMod',error);
      return describe(error);
    } finally {
      this.busy.delete(guild);
    }
  }

  async apply(guild,entries,me,seen) {
    const path = pathFor(guild);
    const lines = [];
    let count = 0;
    for (const {rule,skip} of entries) {
      if (skip) { lines.push(rule.label+' — skipped ('+skip+')'); continue; }
      try {
        const saved = await this.api.send('POST',path,payload(rule));
        if (saved?.enabled!==true || !isId(saved.id) || seen.has(saved.id)
            || saved.guild_id!==guild || !owned(saved,rule,me)) throw new Error('Unconfirmed');
        seen.add(saved.id);
        lines.push(rule.label+' — enabled');
        count++;
      } catch (error) {
        logError('AutoMod create '+rule.id,error);
        lines.push(rule.label+' — '+describe(error));
        // An ambiguous write may have succeeded. Do not retry it blindly.
        if (error.status !== 400) {
          lines.push('Stopped. Check status before continuing.');
          break;
        }
      }
    }
    return ['**New rules enabled: '+count+'**', ...lines, 'Check /automod status in this server.'].join('\n');
  }
}
