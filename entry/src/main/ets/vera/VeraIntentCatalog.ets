/**
 * Intents checked by hand on a phone: their addresses, the parameters they
 * really read and the values those take, with the evidence in a comment on each
 * row. find_intent_function searches them in one pool with celia's index and
 * the phone's own registry (VeraIntentIndex.ets), ranked by similarity like the
 * rest, and offers each as an sdk.call with its real platform keys and values.
 * celia's or the registry's copy of an intent is left out only when a row is
 * the same call: it fixes no parameter and defaults none, names every key the
 * live entry declares, and its address and mode are the live registry's
 * (VeraIntentIndex.catalogCovers). A row for one case of an intent (itemName
 * "bluetooth", fixed or by default) and a row whose address an update has moved
 * are offered beside the live entry, never in place of it.
 *
 * Why a hand-made table at all: most installed intents declare no parameter
 * contract anywhere machine-readable, the platform validates none, and a target
 * is free to answer 0 while ignoring what it was sent. celia's tool catalogue
 * mostly describes calls to the assistant's own dispatch service, not to the
 * app, so its keys are leads rather than contracts (StartNavigate: celia writes
 * dstLoaction, Petal Maps reads dstLocation). What a row says here was watched
 * working (IntentProbe.ets).
 *
 * More rows can come from {filesDir}/vera/intent-catalog.json on one phone
 * (VeraCatalogFile.ets), never from this repository.
 *
 * Pure data, so it imports nothing.
 */

export class IntentParam {
  /** Program-level name of the field; only the row uses it. */
  name: string
  /** 'string' | 'int' */
  kind: string
  /** Key this field becomes in insightIntentParam; a dotted key nests (VeraIntents.ets). */
  platformName: string
  /** Closed set of accepted values; empty when unconstrained. */
  values: string[]
  /** Value translation on the way out ("work" -> the platform's own literal); empty map means identity. */
  valueMap: Map<string, string>
  /**
   * What to send when the program has nothing better: a field the target needs even then (GetSettingSeekBar answers
   * 10010003 without an itemName). Written into the suggested call; '' when the field may be left out.
   */
  defaultValue: string
  constructor(name: string, kind: string, platformName: string, values: string[] = [],
      valueMap: Map<string, string> = new Map<string, string>(), defaultValue: string = '') {
    this.name = name; this.kind = kind; this.platformName = platformName
    this.values = values; this.valueMap = valueMap; this.defaultValue = defaultValue
  }
}

export class IntentSpec {
  /** An internal name for the row; never shown to the model. */
  name: string
  /** Where the intent lives, read from the device -- never guessed. */
  bundle: string
  moduleName: string
  ability: string
  /** The platform's own intent name; '' for a 'launch' row. */
  intentName: string
  params: IntentParam[]
  /** What it does, in plain words: what find_intent_function embeds and shows. */
  summary: string
  /**
   * How the contract was established: 'catalog' -- the standard-intent
   * specification; 'probed' -- the target answered and did it; 'schema' -- the
   * device record declared it; 'ignored' -- the target answers 0 and does not
   * act on what it was sent, so the row is never offered (ignoredIntent).
   */
  tier: string
  /**
   * 'foreground' or 'background': the target declares which it supports, and
   * within that the choice is whether the person should be looking at the app
   * (navigation yes, music no).
   */
  mode: string
  /**
   * 'intent' through insightIntentDriver, or 'launch' by starting the ability
   * with nothing to tell it -- the honest answer when a target has nothing to be
   * told (the calendar's ViewCalendarEvent refuses an empty payload with 10020012).
   */
  via: string
  /**
   * Platform parameters this row always sends, keyed by platform name, which
   * the model never has to invent: one SetSettingSwitch becomes "turn Bluetooth
   * on" by itemName "bluetooth", and an unknown itemName fails silently.
   */
  fixed: Map<string, string>
  constructor(name: string, bundle: string, moduleName: string,
      ability: string, intentName: string, params: IntentParam[], summary: string,
      tier: string, mode: string, via: string = 'intent',
      fixed: Map<string, string> = new Map<string, string>()) {
    this.name = name; this.bundle = bundle
    this.moduleName = moduleName; this.ability = ability; this.intentName = intentName
    this.params = params; this.summary = summary; this.tier = tier; this.mode = mode
    this.via = via; this.fixed = fixed
  }
}

/** The twelve sceneType values the PlayMusicList specification enumerates. */
const MUSIC_SCENES: string[] = ['MORNING_SCENE', 'MIDDAY_SCENE', 'EVENING_SCENE', 'NIGHT_SCENE',
  'WEEKEND_SCENE', 'FESTIVAL_SCENE', 'BIRTHDAY_SCENE', 'ANNIVERSARY_SCENE', 'DRIVE_SCENE',
  'SUBWAY_SCENE', 'TRAVEL_SCENE', 'CITY_SCENE']

/**
 * dstLocationType is prose in the specification -- "家", "公司" -- so the
 * program says home and work and the translation happens here. A Chinese
 * literal in a generated program would be a parameter value invented by the
 * model in all but name.
 */
const DESTINATIONS: Map<string, string> = new Map<string, string>([
  ['home', '家'],
  ['work', '公司'],
])

/**
 * Probed rows, searched alongside the phone's own registry rather than replaced
 * by it. They were emptied once on the grounds that intents come from the
 * registry, but getAllInsightIntentInfo does not return the same set on every
 * phone: on one test phone it gave 33 decorator intents and none of the
 * profile intents, Petal Maps' StartNavigate among them, so every navigation
 * search came back empty and the navigation widgets stopped working. A row here
 * is typed and was checked on a device; it is offered in place of celia's or
 * the registry's copy of the same intent when it is the same call at the same
 * live address (see the top of this file).
 */
export const INTENT_CATALOG: IntentSpec[] = [
  // Contract: the standard-intent catalogue (sceneType is a closed set there);
  // the device record declares inputParams empty, so the catalogue is the only
  // source and the tier is 'catalog'.
  // Target: the device's own intent record --
  //   uiAbility { ability: "MainAbility", executeMode: ["foreground","background"] }
  // and the bundle is installed here (`bm dump -n com.huawei.hmsapp.music`).
  // Background, because it supports it: nobody asking for driving music wants
  // the music app to take over the screen.
  new IntentSpec('playMusicList',
    'com.huawei.hmsapp.music', 'phone', 'MainAbility', 'PlayMusicList',
    [new IntentParam('scene', 'string', 'sceneType', MUSIC_SCENES,
      new Map<string, string>())],
    'puts on a playlist chosen for a moment of the day', 'catalog', 'background', 'intent',
    new Map<string, string>()),

  // Contract: the standard-intent catalogue. Parameters are all optional there,
  // so the record carries the two that need no coordinates -- a destination by
  // name and a mode of travel.
  //
  // Target: the device's own intent record --
  //   uiAbility { ability: "EntryAbility", executeMode: ["foreground"] }
  // Foreground is the only mode it declares, and the right one anyway -- a
  // route the driver cannot see is no route. com.amap.hmapp declares the same
  // intent on entry/EntryAbility and is installed too, so a second row pointing
  // there is a one-line change if the Huawei one refuses.
  new IntentSpec('startNavigate',
    'com.huawei.hmos.maps.app', 'entry', 'EntryAbility', 'StartNavigate',
    [new IntentParam('destination', 'string', 'dstLocationType', ['home', 'work'],
      DESTINATIONS),
     new IntentParam('traffic', 'string', 'trafficType',
      ['Drive', 'Walk', 'Cycle', 'Bus', 'Subway'], new Map<string, string>())],
    'starts navigation to a named place', 'catalog', 'foreground', 'intent',
    new Map<string, string>()),

  // The same intent as startNavigate, aimed at a place instead of at "home".
  //
  // startNavigate fails on a device with no Huawei ID, and the reason is the
  // parameter rather than the intent: dstLocationType "家" is a place only a
  // signed-in profile knows. The specification's other destination parameter
  // asks for nothing of the sort -- dstLocation carries the place itself:
  //
  //   { locationSystem, poiId, locationName, longitude, latitude, address }
  //
  // It is an object, which the scalar record cannot hold, so the row spreads it
  // into one field per leaf and lets the dotted platformName reassemble it in
  // VeraIntents. No part of the language or the compiler is involved.
  //
  // Coordinates are strings in the specification's own example, so they are
  // strings here. They come from the person using the program, never from the
  // model: a made-up latitude is a made-up parameter value.
  //
  // Contract: the standard-intent catalogue. Tier was 'catalog' and that was
  // the whole risk, since com.huawei.hmos.maps.app declares inputParams empty
  // exactly as it does for ViewSearchPageLocal, which it answers with 0 while
  // ignoring the query. The probe came out the other way: sent
  // dstLocation.locationName "北京西站" with its latitude and longitude, and
  // Petal Maps drew a real route to those coordinates -- turn-by-turn screen,
  // speedometer, distance and ETA. Tier is therefore 'probed', which outranks
  // the catalogue guess it started from.
  //
  // Worth keeping straight: the map app ignoring `query` was about that one
  // intent, not about the app. Given parameters it understands, it acts on
  // them.
  new IntentSpec('navigateTo',
    'com.huawei.hmos.maps.app', 'entry', 'EntryAbility', 'StartNavigate',
    [new IntentParam('place', 'string', 'dstLocation.locationName', [],
      new Map<string, string>()),
     new IntentParam('latitude', 'string', 'dstLocation.latitude', [],
      new Map<string, string>()),
     new IntentParam('longitude', 'string', 'dstLocation.longitude', [],
      new Map<string, string>()),
     // Where the journey starts. Leave all three empty and the map uses wherever
     // the phone is, which is right for one-off navigation and wrong for a
     // planned day: the second leg starts where the first one ended, not where
     // the person happened to be when they opened the app.
     //
     // NOT HONOURED by com.huawei.hmos.maps.app. It accepts the parameter,
     // answers 0, and routes from the phone's current position anyway.
     //
     // Established twice, the second time without the confound. The first try
     // sent srcLocation {"Istanbul Airport", 41.2753, 28.7519} with an Istanbul
     // destination and got a route starting near Moscow -- suggestive, but a
     // route across a continent might have failed for its own reasons. So the
     // second try kept both ends a few kilometres apart and next to the phone:
     //   src {"Red Square", 55.7539, 37.6208} -> dst {"Gorky Park", 55.7298, 37.6019}
     // Petal Maps entered turn-by-turn navigation to Gorky Park from where the
     // phone actually was, not from Red Square. Short, routable, still ignored.
     //
     // dstLocation in the same call is honoured, so this is one parameter
     // ignored rather than the app ignoring parameters.
     //
     // com.amap.hmapp declares the same intent and may well honour it, but it
     // cannot be tested without accepting its first-run privacy agreement,
     // which is the device owner's decision to make.
     //
     // Sent regardless: the program is right to say where the leg begins, and
     // the day it describes stays correct even when the map redraws the first
     // leg from wherever the phone happens to be.
     new IntentParam('fromPlace', 'string', 'srcLocation.locationName', [],
      new Map<string, string>()),
     new IntentParam('fromLatitude', 'string', 'srcLocation.latitude', [],
      new Map<string, string>()),
     new IntentParam('fromLongitude', 'string', 'srcLocation.longitude', [],
      new Map<string, string>()),
     new IntentParam('traffic', 'string', 'trafficType',
      ['Drive', 'Walk', 'Cycle', 'Bus', 'Subway'], new Map<string, string>())],
    'starts navigation between two places given by name and coordinates', 'probed', 'foreground',
    'intent', new Map<string, string>()),

  // Opens one section of the music app.
  //
  // The strongest row in this table on the evidence: the device record declares
  // the pageId values itself, with a display name for each, so this is 'schema'
  // tier rather than a name match against the catalogue. That is the same tier
  // as searchInMusic, which worked, and a tier above navigateTo.
  //
  // localSongs is the one that matters here -- music already on the phone, no
  // account and no network. The rest of the declared set is kept because a row
  // costs nothing and the values are the device's own.
  new IntentSpec('openMusicPage',
    'com.huawei.hmsapp.music', 'phone', 'MainAbility', 'JumpFunctionPage',
    [new IntentParam('page', 'string', 'pageId',
      ['localSongs', 'recentPlay', 'favoriteSongs', 'privateFM', 'heartBeat',
       'daily30', 'hotSongs', 'newSongs', 'ringTone'],
      new Map<string, string>())],
    'opens a section of the music app', 'schema', 'foreground', 'intent',
    new Map<string, string>()),

  // Opens the phone's Calendar app -- by launching it, not through an intent.
  //
  // ViewCalendarEvent was tried first and refused an empty payload with the
  // target's own code 10020012. It declares no inputParams and is not a
  // standard intent name, so whatever it wants cannot be established without
  // guessing. "Open the calendar" needs nothing said, so the row launches the
  // ability directly: public API, no system signature, no contract to get wrong.
  new IntentSpec('openCalendar',
    'com.huawei.hmos.calendar', 'phone', 'MainAbility', '',
    [], 'opens the phone\'s calendar app', 'probed', 'foreground', 'launch',
    new Map<string, string>()),

  // The one target here that needs no account, which is why it exists.
  //
  // StartNavigate and PlayMusicList both fail on a device with no Huawei ID --
  // Maps logs AuthorizationWithHuaweiID 1001502001, Music logs "token is null"
  // -- and neither failure is about the intent framework. It is about the
  // parameters: "home" is a place only a signed-in profile knows, and a
  // playlist picked for a moment of the day is a server-side recommendation.
  //
  // ViewSearchPageLocal asks for none of that. Its one parameter is the text to
  // search for, the specification marks it mandatory, and searching a map is
  // anonymous.
  //
  // Contract: the standard-intent catalogue, which documents `query` as a
  // required string and nothing else.
  // Target: the device's own intent record --
  //   uiAbility { ability: "EntryAbility", executeMode: ["foreground"] }
  // Foreground because the point is to look at the results.
  //
  // WARNING: this target answers 0 and comes to the front, but does not act on
  // the query -- it lands on whatever page it was last on. Verified with three
  // different queries from a cold start. The same intent on com.huawei.hmsapp.music
  // does honour it (see searchInMusic below), so the key is right and this
  // implementation is the problem. Kept as a row because the failure is worth
  // having on record, not because it is useful.
  new IntentSpec('searchOnMap',
    'com.huawei.hmos.maps.app', 'entry', 'EntryAbility', 'ViewSearchPageLocal',
    [new IntentParam('query', 'string', 'query', [], new Map<string, string>())],
    'opens the map search page for a place', 'ignored', 'foreground', 'intent',
    new Map<string, string>()),

  // The same standard intent, implemented by a second app -- which is the point
  // of the row, because it is the only way left to find out whether `query` is
  // the right key at all.
  //
  // Maps answers ViewSearchPageLocal with code 0 and comes to the front, but
  // lands on its trip planner with the search text nowhere in sight. Its record
  // declares inputParams empty, so `query` came from the standard catalogue
  // matched on the intent NAME, and a name match is inference: an app may
  // implement a custom intent that happens to share the name and takes its own
  // keys. The executor would settle it -- srcEntry points at
  // ./ets/insightIntents/IntentExecutorImpl.ets -- but the HAP is not readable
  // without root.
  //
  // Answered: it lands. Searching "Beatles" opens the music app's search page
  // with "Beatles" in the field and real results under it -- Artist: The
  // Beatles, 1701 songs, 57 albums -- and no Huawei ID signed in. So `query` is
  // the right key, the payload travels correctly, and Maps simply does not act
  // on it. Two apps, one standard intent, one honours the contract and one
  // reports success without doing the work.
  //
  // Which is the standing warning about this tier made concrete: a result code
  // is chosen by the target's developer, so a zero is the target talking, not
  // proof that the call did anything.
  new IntentSpec('searchInMusic',
    'com.huawei.hmsapp.music', 'phone', 'MainAbility', 'ViewSearchPageLocal',
    [new IntentParam('query', 'string', 'query', [], new Map<string, string>())],
    'opens the music search page for a song or artist', 'catalog', 'foreground', 'intent',
    new Map<string, string>()),

]

/**
 * Apps that answer a call from this app and then do nothing, so offering them only makes widgets that fail
 * quietly. com.huawei.hmos.clock answers 0 to CreateTimer and creates no timer, and does not open from here
 * either; a timer belongs in the program itself (ui.Ticker). Kept out of find_intent_function, and refused at
 * run time with an error rather than reported as done.
 */
const UNREACHABLE_BUNDLES: string[] = ['com.huawei.hmos.clock']

/**
 * Whether `bundle`/`intentName` is a target known to answer "ok" and do nothing it was asked: tier 'ignored'
 * in the catalogue above. It is never offered to the model, from the catalogue, the device's own descriptions or
 * the registry, so no program promises a search that the map then does not run.
 */
export function ignoredIntent(bundle: string, intentName: string): boolean {
  for (let spec of INTENT_CATALOG) {
    if (spec.tier === 'ignored' && spec.bundle === bundle && spec.intentName === intentName) { return true }
  }
  return false
}

/** Whether `target` (bundle, or bundle/module/ability[/IntentName]) is one of those apps. */
export function unreachableTarget(target: string): boolean {
  return UNREACHABLE_BUNDLES.indexOf(target.split('/')[0].trim()) >= 0
}
