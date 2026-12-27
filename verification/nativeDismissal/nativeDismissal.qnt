

module nativeDismissal {

  type Form = {route:str,stage:str,lease:str,snapshot:str}
  pure val popup = {route:"control",stage:"waiting",lease:"original",snapshot:"none"}
  pure val inlineForm = {route:"inline",stage:"sending",lease:"original",snapshot:"none"}
  pure val refused = Set("reattaching","handoff")
  pure val uncertain = Set("ambiguous","disconnected")
  pure val events = Set("register","show","pause","dismiss","stale","claim").union(refused).union(uncertain)
  pure def advance(s:Form,e:str):Form = {

    if (s.route=="inline") {
      if (s.stage!="sending") s
      else if (refused.contains(e)) s.with("stage","pending")
      else if (uncertain.contains(e)) s.with("stage","unknown")
      else s
    }
    else if (s.route=="detached") s
    else if (e=="dismiss" and s.lease=="original") {
      val released = s.with("lease","free")
      if (s.route=="paused") released.with("route","detached").with("snapshot","none")
      else if (s.stage=="shown") released.with("snapshot","free")
      else released
    }
    else if (s.route=="paused") s
    else if (e=="pause") s.with("route","paused")
    else if (e=="register" and s.stage=="waiting") s.with("stage","registered").with("snapshot",s.lease)

    else if (e=="show" and s.stage=="registered") s.with("stage","shown").with("snapshot",s.lease)
    else if (e=="claim" and s.stage=="shown" and s.lease=="free") s.with("lease","fresh").with("snapshot","fresh")
    else s
  }
  pure def legal(s:Form,e:str):bool = {
    val t = advance(s,e)
    all {
      (e=="stale" or s.route=="detached" or Set("pending","unknown").contains(s.stage)) implies t==s,
      (s==inlineForm and refused.contains(e)) implies t.stage=="pending",
      (s==inlineForm and uncertain.contains(e)) implies t.stage=="unknown",
      (s.route=="control" and e=="dismiss") implies (t.route=="control" and t.stage==s.stage and t.lease!="original"),
      (s.route!="detached" and t.route=="detached") == (s.route=="paused" and e=="dismiss" and s.lease=="original"),
      (s.lease=="free") implies t.lease!="original",
      (s.lease=="fresh" or Set("register","show").contains(e)) implies t.lease==s.lease,
      (t.route=="control" and t.stage=="shown") implies t.snapshot==t.lease,
      (s.route=="control" and s.stage=="registered" and e=="dismiss") implies t.snapshot==s.snapshot,
      (s.route=="control" and s.stage=="shown" and s.lease=="free" and e=="claim") implies t.lease=="fresh"
    }
  }
  pure def extend(xs:Set[Form]):Set[Form] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(5).fold(Set(popup,inlineForm),(xs,_)=>extend(xs))
  var state:Form
  var event:str
  action init = all {state'=popup,event'="popup"}
  action inline = all {state'=inlineForm,event'="inline"}
  action take(e:str):bool = all {state'=advance(state,e),event'=e}
  action step = {nondet e = events.oneOf() take(e)}
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    reachable.exists(s=>s.route=="control" and s.stage=="registered" and s.snapshot=="original" and s.lease=="free"))
  run prefixReplayTest = init.then(take("stale")).then(take("dismiss")).then(take("register"))
    .then(take("show")).then(take("claim")).then(take("dismiss"))
  run registeringReplayTest = init.then(take("register")).then(take("dismiss")).then(take("show")).then(take("claim"))
  run pausedReplayTest = init.then(take("pause")).then(take("stale")).then(take("dismiss"))
  run reconnectReplayTest = inline.then(take("reattaching")).then(take("dismiss"))
  run handoffReplayTest = inline.then(take("handoff")).then(take("dismiss"))
  run ambiguousReplayTest = inline.then(take("ambiguous")).then(take("dismiss"))
  run disconnectedReplayTest = inline.then(take("disconnected")).then(take("dismiss"))
}
