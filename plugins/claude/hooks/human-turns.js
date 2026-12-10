

export class HumanTurns {
  pending = new WeakMap();
  latest = new WeakMap();
  input = new WeakMap();
  attestedTurns = new WeakMap();

  bound = [];
  takeBound() { const bound = this.bound; this.bound = []; return bound; }
  begin(context) {
    const entry={before:this.latest.get(context),previous:this.input.get(context)};
    this.input.set(context,entry);
    return entry;
  }


  yieldTo(context,entry,text) {
    if(this.input.get(context)!==entry)return;
    const previous=entry.previous;
    if(previous&&!(typeof text==='string'&&previous.text===text))this.input.set(context,previous);else this.input.delete(context);
  }
  matches(candidate, text) {
    return candidate.text === text || candidate.command && text.includes('<command-name>/' + candidate.command + '</command-name>');
  }
  consume(context, pending, index, turnId) {

    const after = pending[index].after;
    const remaining = pending.filter((value, position) => position > index || value.after !== after);
    if (turnId) for (const value of pending) if (!remaining.includes(value) && value.entry) this.bound.push({ entry: value.entry, turnId });
    if (remaining.length) this.pending.set(context, remaining); else this.pending.delete(context);
  }
  evidence(context,candidate,turn) {
    const entry=candidate.entry;

    if(entry && this.input.get(context)===entry && entry.first===turn && candidate.origin && turn.turnId && candidate.text===turn.text) {
      this.input.delete(context);
      this.attestedTurns.set(context,turn.turnId);
      return {human_origin:candidate.origin,human_turn_id:turn.turnId,human_input_at:turn.startedAt};
    }
    return {};
  }
  submit(context, event, result, before, entry, origin) {
    if (result?.drop !== undefined || typeof result?.text !== 'string') return false;
    if (entry) entry.text = result.text;
    const current = this.latest.get(context);

    const candidate = { after: event.turnId ?? before?.turnId, text: result.text, command: event.command?.name,entry,origin };
    const pending = this.pending.get(context) ?? [];
    pending.push(candidate);
    if (current && current !== before && current.turnId !== candidate.after && this.matches(candidate, current.text)) {
      this.consume(context, pending, pending.length - 1, current.turnId);
      return { turnId: current.turnId,...this.evidence(context,candidate,current) };
    }

    if (pending.length > 64) pending.splice(0, pending.length - 64);
    this.pending.set(context, pending);
    return false;
  }
  start(context, event, startedAt) {
    const turn={ turnId: event.turnId, text: event.text ?? '', startedAt };
    this.latest.set(context,turn);
    const entry=this.input.get(context);
    if(entry && !entry.first)entry.first=turn;
    const pending = this.pending.get(context);
    const index = pending?.findIndex(value => value.after !== event.turnId && this.matches(value, event.text ?? '')) ?? -1;
    if (index < 0) return false;
    this.consume(context, pending, index, event.turnId);
    return this.evidence(context,pending[index],turn);
  }
  current(context, turnId) {
    const current = this.latest.get(context);
    return !current || current.turnId === turnId;
  }
  attested(context,turnId) {
    return !!turnId&&this.attestedTurns.get(context)===turnId&&this.latest.get(context)?.turnId===turnId;
  }



  fold(context, folded, turnId) {
    const pending = this.pending.get(context);
    if (!pending?.length || !folded || !turnId) return false;
    const during = value => value.after === turnId;
    const index = typeof folded.exact === 'string' ? pending.findIndex(value => during(value) && value.text === folded.exact)
      : typeof folded.text === 'string' ? pending.findIndex(value => during(value) && typeof value.text === 'string' && value.text && folded.text.includes(value.text)) : -1;
    if (index < 0) return false;
    const [candidate] = pending.splice(index, 1);
    if (!pending.length) this.pending.delete(context);
    if (candidate.entry) this.bound.push({ entry: candidate.entry, turnId });
    return true;
  }
  clear(context) { this.pending.delete(context); this.latest.delete(context); this.input.delete(context); this.attestedTurns.delete(context); this.bound = []; }
}
