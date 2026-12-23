const { refuseIfLocked } = require('../lib/mystio-gate');
// api/song.js
// POST { transcript: string } -> { title, artist, spotifyUri, spotifyUrl }
//
// Two-step resolution, not just text cleanup: a raw conversational transcript
// ("oh my first crush... let me think, I think it was... Yesterday by the
// Beatles") isn't clean enough to reliably hit ONE song on Spotify by itself
// -- titles collide across artists/covers, and speech-to-text mangles names.
// So this (1) asks an LLM to pull a rough title/artist guess out of the
// transcript, then (2) verifies that guess against Spotify's own Search API
// and returns whatever Spotify itself resolves it to -- a real catalog match,
// not a hopeful string. The response includes a direct spotify:track: URI,
// which opens that exact song with zero ambiguity, rather than a text search
// the destination app would still have to disambiguate itself.

module.exports = async function handler(req, res) {
  // The server lock (lib/mystio-gate.js): off until MYSTIO_LOCK=on.
  if (await refuseIfLocked(req, res, 'song,lookups')) return;
  // ── Diagnostic sink ────────────────────────────────────────────────────────
  // A POST carrying `diag` is not a song lookup. It is the app reporting what
  // actually happened on a Spotify playback attempt, so a fault can be read
  // here instead of relayed through a tester one sentence at a time.
  //
  // HERE rather than in its own api/ file because this project is at the
  // twelve-function Vercel Hobby cap, same as shine-booking. No database on
  // this backend either, so it goes to the runtime log -- which on Hobby is
  // kept for ONE HOUR. Read it promptly or it is gone.
  //
  // Deliberately carries no token and no credential; it is device names, track
  // ids and HTTP results.
  if (req.method === 'POST') {
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
    if (b && b.diag) {
      console.log('SPOTIFY-DIAG ' + JSON.stringify(b.diag).slice(0, 4000));
      return res.status(200).json({ logged: true });
    }

    // ── Celebrity -> the thing they are best known for ───────────────────────
    // POST { famousFor: "Tom Cruise" } -> { title, kind, alternates: [] }
    //
    // HERE rather than in api/famous.js for the same reason the diagnostic
    // sink above is here: this project sits on exactly twelve functions and
    // Vercel Hobby allows twelve. A thirteenth file does not fail at runtime,
    // it fails the BUILD, and takes the working endpoints down with it.
    //
    // It belongs here anyway. This file already means "a rough human phrase
    // in, one authoritative title out, the credential staying server-side",
    // which is the whole job.
    //
    // No TMDB. The obvious source for this is TMDB's known_for, which is
    // ranked by real popularity rather than by a model's impression of it --
    // but it needs an account, a key, and a key rotation story, and OPENAI_API
    // _KEY is already here. If the answers disappoint, TMDB is the upgrade and
    // this function is where it goes.
    // ── Keypad digits -> the name they spell ─────────────────────────────────
    // POST { t9: "77492" } -> { names: [ "Priya", ... ] }
    //
    // Only reached when the app's own bundled lists have already missed. The
    // offline path handles the common names instantly and without a signal;
    // this exists for Siobhan, Anushka, Kwame and everyone else no bundled
    // list of eight hundred names was ever going to contain.
    //
    // The digits constrain the answer hard, which is what makes a model
    // trustworthy here: it is not inventing a name, it is being asked which
    // real names fit a pattern that admits very few.
    if (b && typeof b.t9 === 'string' && /^[2-9]+$/.test(b.t9.trim())) {
      if (!process.env.OPENAI_API_KEY) {
        return res.status(500).json({ error: 'OPENAI_API_KEY is not configured' });
      }
      try {
        const found = await namesForKeypad(b.t9.trim());
        // `debug` returns what the model actually said alongside what survived
        // verification. Without it a rejected answer and an empty answer look
        // identical from the outside, which is a whole deploy wasted guessing
        // which one happened.
        return res.status(200).json(
          b.debug ? found : { names: found.names }
        );
      } catch (e) {
        return res.status(200).json({ error: String(e && e.message ? e.message : e) });
      }
    }

    // ── Anything said or written -> the film or TV show it means ───────────
    // POST { movie: "dill wally dull hanya" }
    //   -> { title, kind, year, language, alternates: [] }
    //
    // Same file and same reason as the modes around it (twelve functions).
    // Any industry and language. The input is whatever a capture produced, so
    // it is often wrong in a specific way -- misheard, misspelled, a
    // handwriting misread, a nickname, a description -- and the model is asked
    // to undo exactly those.
    if (b && typeof b.movie === 'string' && b.movie.trim()) {
      if (!process.env.OPENAI_API_KEY) {
        return res.status(500).json({ error: 'OPENAI_API_KEY is not configured' });
      }
      try {
        const found = await identifyWork(b.movie.trim(), b.indian === true);
        if (!found || !found.title) {
          return res.status(200).json({ error: `No film or show found for "${b.movie.trim()}"` });
        }
        return res.status(200).json(found);
      } catch (e) {
        return res.status(200).json({ error: String(e && e.message ? e.message : e) });
      }
    }

    if (b && typeof b.famousFor === 'string' && b.famousFor.trim()) {
      if (!process.env.OPENAI_API_KEY) {
        return res.status(500).json({ error: 'OPENAI_API_KEY is not configured' });
      }
      try {
        const found = await bestKnownWork(b.famousFor.trim());
        if (!found || !found.title) {
          return res.status(200).json({ error: `Nothing found for "${b.famousFor.trim()}"` });
        }
        return res.status(200).json(found);
      } catch (e) {
        return res.status(200).json({ error: String(e && e.message ? e.message : e) });
      }
    }
    // ── A song title -> the YouTube video that IS that song ────────────────
    // POST { youtube: "Yesterday The Beatles" }
    //   -> { videoId, title, channel, alternates: [{ videoId, title, channel }] }
    //
    // Fourth mode in this file, same twelve-function reason as the three above.
    //
    // A search URL was the obvious shortcut and is the wrong thing entirely:
    // youtube.com/results?search_query=... lands on a LIST, and a spectator
    // holding their own phone is then looking at search results with the song
    // they named sitting in them, which reads as a search having been typed.
    // Only a /watch?v= URL opens the app already playing, which is the effect.
    //
    // Asking a model for the video id is the "Sandy for 77492" failure again:
    // an eleven-character opaque id is exactly the kind of string a model will
    // produce confidently and wrongly, and a wrong id is a 404 in the
    // spectator's hand. So this is a real search against YouTube's own index,
    // and what comes back is a video that certainly exists.
    //
    // Alternates ride along because the search returns five results for the
    // same 100 quota units as one. The first hit is nearly always the official
    // video; when it is a cover or a lyric video, having the next four already
    // in hand is the difference between choosing again and starting over.
    if (b && typeof b.youtube === 'string' && b.youtube.trim()) {
      if (!process.env.YOUTUBE_API_KEY) {
        return res.status(500).json({ error: 'YOUTUBE_API_KEY is not configured' });
      }
      try {
        const found = await youtubeSearch(b.youtube.trim());
        if (!found || !found.videoId) {
          return res.status(200).json({ error: `Nothing on YouTube for "${b.youtube.trim()}"` });
        }
        return res.status(200).json(found);
      } catch (e) {
        return res.status(200).json({ error: String(e && e.message ? e.message : e) });
      }
    }

    // ── Slow Reveal: a downloadable clip for an EXACT track ────────────────
    // POST { preview: true, uri?: "spotify:track:..", title, artist, market }
    //   -> { title, artist, spotifyUri, durationMs, preview, source, artwork }
    //
    // The plain Spotify routine plays the right recording because it uses the
    // resolved spotify:track: id. Slow Reveal needs the SAME recording as a
    // file it can slow down, so it asks here with that id: Spotify's own 30s
    // preview when it still has one, else an iTunes clip pinned by DURATION --
    // a karaoke, cover or same-name different song has a different length, so
    // the length tells the real recording from a text-search near-miss (the
    // "right name, wrong audio" Slow Reveal bug, 2026-12-22). null preview with
    // no duration match lets the app fall back to its own text finder.
    if (b && b.preview === true) {
      if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_CLIENT_SECRET) {
        return res.status(500).json({ error: 'SPOTIFY creds not configured' });
      }
      const pmkt = (typeof b.market === 'string' && /^[A-Za-z]{2}$/.test(b.market)) ? b.market.toUpperCase() : 'US';
      const pid = spotifyIdFrom(b.uri || b.id);
      const ptitle = typeof b.title === 'string' ? b.title.trim() : '';
      const partist = typeof b.artist === 'string' ? b.artist.trim() : '';
      if (!pid && !ptitle) return res.status(400).json({ error: 'Missing track' });
      try {
        const token = await getSpotifyToken();
        const track = pid ? await spotifyTrackById(pid, pmkt, token)
                          : await searchSpotifyTrack(ptitle, partist, pmkt);
        if (!track || !track.uri) return res.status(200).json({ error: `No match for "${ptitle || pid}"` });
        const art = (track.album && track.album.images && track.album.images[0] && track.album.images[0].url) || null;
        let preview = track.preview_url || null;
        let source = preview ? 'spotify' : null;
        let artwork = art;
        if (!preview) {
          const it = await itunesPreviewByDuration(track);
          if (it) { preview = it.url; source = 'itunes'; artwork = it.artwork || art; }
        }
        return res.status(200).json({
          title: track.name,
          artist: (track.artists || []).map((a) => a.name).join(', '),
          spotifyUri: track.uri,
          durationMs: track.duration_ms,
          preview, source, artwork,
        });
      } catch (e) {
        return res.status(500).json({ error: String(e && e.message ? e.message : e) });
      }
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY is not configured' });
  if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_CLIENT_SECRET) {
    return res.status(500).json({ error: 'SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET are not configured' });
  }

  // The app sends the market it read from the listener's own Spotify profile.
  // Defaulting to US rather than omitting it: an omitted market is what caused
  // the silent no-op, and US is right for every tester so far. A wrong market
  // fails loudly (no match) instead of silently (accepted, never plays).
  const { transcript, indian, market } = req.body || {};
  const mkt = (typeof market === 'string' && /^[A-Za-z]{2}$/.test(market))
    ? market.toUpperCase() : 'US';
  if (typeof transcript !== 'string' || !transcript.trim()) {
    return res.status(400).json({ error: 'Missing transcript' });
  }

  try {
    const guess = await extractSongGuess(transcript.trim(), indian === true);
    if (!guess || !guess.title) {
      return res.status(200).json({ error: 'No song identifiable in that transcript' });
    }

    const track = await searchSpotifyTrack(guess.title, guess.artist, mkt);
    if (!track) {
      return res.status(200).json({ error: `No Spotify match for "${guess.title}"${guess.artist ? ' by ' + guess.artist : ''}`,
        guess: req.body && req.body.debug ? guess : undefined });
    }

    // is_playable comes back only when a market was supplied, which is the
    // other reason to always send one: it lets the app say WHY nothing played
    // instead of reporting a successful request that did nothing.
    if (track.is_playable === false) {
      console.log('SPOTIFY-DIAG', JSON.stringify({
        note: 'match found but NOT playable in market', market: mkt,
        uri: track.uri, title: track.name,
      }));
    }

    return res.status(200).json({
      title: track.name,
      artist: track.artists.map((a) => a.name).join(', '),
      spotifyUri: track.uri,
      spotifyUrl: track.external_urls && track.external_urls.spotify,
      market: mkt,
      playable: track.is_playable !== false,
      guess: req.body && req.body.debug ? guess : undefined,
    });
  } catch (err) {
    console.error('song resolve error:', err);
    return res.status(500).json({ error: err.message });
  }
};

// Deliberately asks for STRICT JSON back (response_format) rather than
// parsing free-form prose -- this is a server endpoint feeding a live
// performance, not a chat UI, so the output needs to be reliably parseable,
// not just readable.
async function extractSongGuess(transcript, indian) {
  // With the Indian-songs bias on, the extractor is told the song is likely
  // Indian (Bollywood/film or regional) and to lean toward playback singers,
  // romanized titles, and the film name as artist context -- which is what
  // actually makes the downstream Spotify search resolve a Hindi/Tamil/etc.
  // title instead of missing. A PREFERENCE, not a filter (Shine, 2026-10-15):
  // told the song "is likely Indian", it refused "Hello by Adele" outright,
  // and an Indian audience names English songs too.
  const systemContent = indian
    ? 'You extract the song being discussed in a conversation transcript. ' +
      'The audience is Indian, so the song is OFTEN Indian -- a Bollywood/film ' +
      'song or a regional (Hindi, Tamil, Telugu, Punjabi, etc.) song -- but ' +
      'not always: an English or other Western song named clearly (for ' +
      'example "Hello by Adele") is exactly that song, and you return it ' +
      'as named. Lean Indian only when the words are mangled or ambiguous. ' +
      'The transcript is English speech-to-text and may have mangled the ' +
      'title or artist. For an Indian song, use your knowledge of Indian ' +
      'music to recover the actual song: give the ' +
      'commonly-searchable romanized title, and for a film song set the ' +
      'playback singer(s) as artist when you know them (e.g. Arijit Singh, ' +
      'Shreya Ghoshal, Lata Mangeshkar, Kishore Kumar, Sonu Nigam, ' +
      'A.R. Rahman, Neha Kakkar), otherwise the music director or film name. ' +
      'Respond with ONLY a JSON object: {"title": string, "artist": string}. ' +
      'If an artist is not identifiable, use "" for artist. ' +
      'If no specific song is identifiable, respond with {"title": "", "artist": ""}.'
    : 'You identify the ONE song a person is naming. The input is usually not a ' +
      'sentence: it is the few words a spectator jotted or half-remembered -- a ' +
      'scrap of the lyrics or title plus, very often, the artist, in any order and ' +
      'any case. For example "pink leave me alone im lonely" means the P!nk song ' +
      '"Leave Me Alone (I\'m Lonely)", artist Pink; "alone heart" means "Alone" by ' +
      'the band Heart. A bare word that is a well-known act (pink, heart, queen, ' +
      'adele, eminem, sia) is the ARTIST, not part of the title. USE the artist to ' +
      'choose the right song when a title is shared by many -- there are many ' +
      'different songs called "Alone" and "Leave Me Alone", and the artist is how ' +
      'you tell them apart. Give the real, commonly-searchable title and the ' +
      "artist's ordinary spelling (Pink, not P!NK). " +
      'Respond with ONLY a JSON object: {"title": string, "artist": string}. ' +
      'Only leave artist "" when the words genuinely contain no artist. ' +
      'If no specific song is identifiable, respond with {"title": "", "artist": ""}.';

  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: transcript },
      ],
      temperature: 0,
    }),
  });

  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw new Error(data.error?.message || 'Song extraction failed');
  }

  const data = await r.json();
  const content = data.choices?.[0]?.message?.content || '{}';
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  const artist = typeof parsed.artist === 'string' ? parsed.artist.trim() : '';
  return title ? { title, artist } : null;
}

// Client Credentials flow (app-level auth, no Spotify user login needed --
// this app only ever does catalog search, never anything user-specific).
// Cached at module scope so a warm serverless container reuses the same
// token across requests instead of re-authenticating every single capture;
// tokens last an hour, refreshed a minute early to avoid an edge-of-expiry
// race.
let cachedSpotifyToken = null;
let cachedSpotifyTokenExpiresAt = 0;

async function getSpotifyToken() {
  if (cachedSpotifyToken && Date.now() < cachedSpotifyTokenExpiresAt) {
    return cachedSpotifyToken;
  }
  const creds = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${creds}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw new Error(data.error_description || 'Spotify auth failed');
  }
  const data = await r.json();
  cachedSpotifyToken = data.access_token;
  cachedSpotifyTokenExpiresAt = Date.now() + (data.expires_in - 60) * 1000;
  return cachedSpotifyToken;
}

// Comparable form of a title: lower case, no punctuation, no bracketed or
// dashed suffix. Spotify's own titles carry a lot of those -- "Liberian Girl -
// 2012 Remastered Version", "Song (feat. X)" -- and none of it is what anybody
// said out loud.
function normaliseTitle(t) {
  return String(t || '')
    .toLowerCase()
    .split(' - ')[0]
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// How close two strings are, 0 to 1, by edit distance over the longer one.
// Small and dependency-free on purpose: this file has no npm packages and the
// strings are a few words long.
function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

async function spotifySearch(q, limit, token, market, offset = 0) {
  // The market is not a nicety. Searching WITHOUT it returns catalogue-wide
  // track ids that may not be playable where the listener actually is, and
  // Spotify does not refuse a play aimed at one -- it accepts the request and
  // then loads nothing, leaving the player at is_playing=false with a null
  // item. That is precisely the trace Greg kept producing. With a market,
  // Spotify relinks to the id that IS playable for him.
  const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=${limit}`
    + (offset ? `&offset=${offset}` : '')
    + (market ? `&market=${encodeURIComponent(market)}` : '');
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw new Error(data.error?.message || 'Spotify search failed');
  }
  const data = await r.json();
  return data.tracks?.items || [];
}

const artistMatches = (track, artist) => {
  if (!artist) return true;
  const want = String(artist).toLowerCase();
  return (track.artists || []).some((a) => {
    const got = String(a.name || '').toLowerCase();
    return got.includes(want) || want.includes(got) || similarity(got, want) >= 0.7;
  });
};

// How far a track's raw name is from the plain studio recording. A spectator
// says "Alone by Heart"; Spotify's first field match is just as often a
// karaoke, tribute, live or sped-up cut with that exact title AND artist, so
// the name reads right and the wrong audio plays. Higher = further from what
// they meant. Checks the RAW name, since the markers live in the brackets and
// suffixes normaliseTitle strips off.
function versionPenalty(name) {
  const s = String(name || '').toLowerCase();
  const has = (re) => re.test(s);
  let p = 0;
  // Almost never the real song, even when title and artist line up.
  if (has(/karaoke|tribute|originally performed|made famous|made popular by|in the style of|as made famous|backing track|instrumental|cover version|\bcovers?\b|8[\s-]?bit|lullaby|music box|soundalike|sound-?a-?like|rendition|meditation|\bremake\b/)) p += 60;
  // The right recording in a form nobody asked for by default.
  if (has(/\blive\b|\bremix\b|re-?recorded|re-?recording|\bmashup\b|sped[\s-]?up|speed[\s-]?up|\bslowed\b|\breverb\b|nightcore/)) p += 25;
  // Same recording, lightly reissued -- fine to fall back to.
  if (has(/remaster|radio edit|\bacoustic\b|\bdemo\b|single version|mono version|\breprise\b/)) p += 6;
  return p;
}

// Pick the best Spotify track for what was said: the closest title by the
// right artist, preferring the plain studio recording over karaoke/live/
// sped-up cuts with the same name (the "right name, wrong audio" case). A
// non-latin title normalises to empty, so there its similarity cannot speak
// and the candidate clears the floor on artist alone, ranked by version and
// reach. Returns null when nothing clears the floor.
function pickBest(candidates, wanted, artist, floor = 0.6) {
  let best = null, bestScore = -Infinity;
  for (const t of candidates || []) {
    if (!t || !t.uri) continue;
    if (!artistMatches(t, artist)) continue;
    const norm = normaliseTitle(t.name);
    const sim = (!norm || !wanted) ? floor : similarity(norm, wanted);
    if (sim < floor) continue;
    const score = sim * 100 - versionPenalty(t.name) + (t.popularity || 0) * 0.1;
    if (score > bestScore) { bestScore = score; best = t; }
  }
  return best;
}

/// Find the track, tolerating a misheard word.
///
/// Whisper gets one syllable wrong and the whole effect dies: "Liberian Girl"
/// comes back as "Librarian Girl", `track:Librarian Girl` is a FIELD match, and
/// a field match does not do near-misses. One search, no match, nothing played.
///
/// So: three tries, loosening only after the tighter one finds nothing. The
/// strict query stays first because it is what stops "same title, different
/// artist" -- the ambiguity this endpoint exists to remove. Nothing that
/// succeeds today changes; this only reaches cases that already returned null.
async function searchSpotifyTrack(title, artist, market) {
  const token = await getSpotifyToken();
  const wanted = normaliseTitle(title);

  // 1. Exact, field-scoped. Precision first -- but take SEVERAL and choose the
  //    plain studio recording, not whatever variant Spotify ranks top. A
  //    karaoke, live or sped-up cut shares the exact title and artist, so a
  //    blind exact[0] was the "right name, wrong audio" bug (2026-12-22).
  const strict = artist ? `track:${title} artist:${artist}` : title;
  const exact = await spotifySearch(strict, 10, token, market);
  const exactPick = pickBest(exact, wanted, artist, 0.72);
  if (exactPick) return exactPick;

  // 2. Plain keywords. Spotify's own matcher is far more forgiving than a
  //    field query, and this is where most single-word mishearings recover.
  //    Pick the cleanest match by the right artist, not just the first.
  const loose = await spotifySearch([title, artist].filter(Boolean).join(' '), 10, token, market);
  const loosePick = pickBest(loose, wanted, artist, 0.6);
  if (loosePick) return loosePick;

  // 3. Everything by that artist, then the closest title. This is the one that
  //    turns "Librarian Girl" into "Liberian Girl": same artist, one letter
  //    out, and comparing the words directly finds what no query would.
  if (artist) {
    // Five pages of ten, not one of fifty. Spotify now caps a search at 10
    // for this app and answers 50 with "Invalid limit", which failed the
    // WHOLE request: "movie Tezaab, ek do teen" came back as that error
    // instead of a song (2026-10-15). A page that fails is skipped.
    const pages = await Promise.all([0, 10, 20, 30, 40].map((off) =>
      spotifySearch(`artist:${artist}`, 10, token, market, off).catch(() => [])));
    // 0.62 keeps "librarian girl" -> "liberian girl" (0.86) and rejects a
    // different song by the same artist, which would be worse than failing:
    // a wrong track plays confidently and nobody knows why.
    const pick = pickBest(pages.flat(), wanted, artist, 0.62);
    if (pick) return pick;
  }

  // 4. The artist is known but nothing matched yet: search the TITLE alone and
  //    keep only recordings BY that artist. Handles a mistyped title word
  //    without ever crossing to another act.
  if (artist) {
    const byTitle = await spotifySearch(title, 10, token, market).catch(() => []);
    const pick = pickBest(byTitle, wanted, artist, 0.55);
    if (pick) return pick;
  }

  // 5. No regression: if the title floor rejected everything but the field
  //    search did return a confident, artist-scoped match, fall back to it --
  //    the strict query was already constrained to the artist. A title-only
  //    grab is allowed ONLY when no artist was given, since with an artist in
  //    hand that is exactly how "Leave Me Alone" by Pink came back as Michael
  //    Jackson's far more popular song with the same title.
  if (exact[0]) return exact[0];
  if (!artist && loose[0] && similarity(normaliseTitle(loose[0].name), wanted) >= 0.62) return loose[0];

  return null;
}

// "spotify:track:ID" or an open.spotify.com/track/ID URL -> the bare id.
function spotifyIdFrom(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/track[:/]([A-Za-z0-9]+)/);
  if (m) return m[1];
  return /^[A-Za-z0-9]{22}$/.test(s.trim()) ? s.trim() : null;
}

// The exact track by its id, so the clip is for the same recording the plain
// routine plays. A market relinks to the id that is playable where the
// listener actually is (the same reason spotifySearch always sends one).
async function spotifyTrackById(id, market, token) {
  const url = `https://api.spotify.com/v1/tracks/${encodeURIComponent(id)}`
    + (market ? `?market=${encodeURIComponent(market)}` : '');
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  return await r.json().catch(() => null);
}

// An iTunes 30s preview for THIS Spotify recording, for when Spotify's own
// preview_url is null (it nulled most of them in 2024). Search by title +
// primary artist, keep only same-artist, close-title results, then take the
// one whose length is within 4s of the Spotify track. Length is what
// separates the real recording from a karaoke/cover/other song of the same
// name. null when nothing qualifies -- the app then uses its own finder.
async function itunesPreviewByDuration(track) {
  const title = track.name || '';
  const artist = (track.artists && track.artists[0] && track.artists[0].name) || '';
  const term = [title, artist].filter(Boolean).join(' ');
  if (!term.trim()) return null;
  try {
    const url = 'https://itunes.apple.com/search?media=music&entity=song&limit=25&term='
      + encodeURIComponent(term);
    const r = await fetch(url);
    if (!r.ok) return null;
    const data = await r.json();
    const results = (data.results || []).filter((x) => x.previewUrl && x.trackTimeMillis);
    const wantMs = track.duration_ms || 0;
    const wantT = normaliseTitle(title);
    const al = artist.toLowerCase();
    let best = null, bestDelta = Infinity;
    for (const x of results) {
      const xa = String(x.artistName || '').toLowerCase();
      if (al && !(xa.includes(al) || al.includes(xa))) continue;
      // A tribute act's name ("Hello Adele Tribute") passes the loose artist
      // check and can sit a second off the real length, so bar the non-studio
      // cuts outright: karaoke/tribute/cover by name OR artist, and live/remix
      // too -- the slow reveal wants the plain recording.
      if (versionPenalty(x.trackName) >= 25 || versionPenalty(x.artistName) >= 60) continue;
      if (similarity(normaliseTitle(x.trackName), wantT) < 0.6) continue;
      const delta = Math.abs((x.trackTimeMillis || 0) - wantMs);
      if (wantMs && delta > 4000) continue;   // more than 4s off = a different cut
      if (delta < bestDelta) { bestDelta = delta; best = x; }
    }
    if (!best) return null;
    const artwork = String(best.artworkUrl100 || '').replace('100x100', '600x600') || null;
    return { url: best.previewUrl, artwork };
  } catch (e) { return null; }
}

// One name in, the work they are best known for out.
//
// ALTERNATES ARE RETURNED, not just the winner, and that is deliberate. "Best
// known" is genuinely arguable for a lot of people -- Tom Cruise is Top Gun to
// one room and Mission: Impossible to the next -- so the app is given the
// runners-up to fall back on, the same way a handwriting recogniser hands over
// its other candidates instead of insisting on the first.
//
// Asked for the single most POPULAR rather than the best or the most
// acclaimed: a spectator naming a celebrity is thinking of the famous one, not
// the one that won things.
//
// Searches the web first, for the same reason as the movie lookup below: a
// name that became famous after the model's training cutoff, or whose
// best-known work has since changed, gets a stale or invented answer. The
// prompt keeps "most famous, not most recent", because search results lean
// toward whatever is in the news this week.
const FAMOUS_PROMPT =
  'You name the single film or television show a person is MOST FAMOUS for. ' +
  'Most popular and most widely recognised, not most acclaimed and not most recent. ' +
  'A work where they played the lead or the role people know them by outranks one where they had a ' +
  'supporting part, even if the supporting part came first. ' +
  'Answer JSON only: {"title": string, "kind": "film"|"tv", "alternates": [string, string]}. ' +
  'title is the work\'s common name with no year and no subtitle unless the subtitle is how ' +
  'everyone says it. alternates are the next two best-known works, most famous first. ' +
  'If the name is not a real public figure, or you are not confident, answer {"title": ""}.';

// Shine's fixed answers: these win over the lookup every time. Add a line
// whenever he disagrees with what it picks for someone he uses in a show.
// Keys are lower-case letters only; a spoken name within one letter of a key
// (naslin, nazlen) still matches, since speech recognition rarely spells a
// less familiar name the same way twice.
const FAMOUS_FIXED = {
  naslen: { title: 'Premalu', kind: 'film', alternates: ['Lokah Chapter 1: Chandra', 'Alappuzha Gymkhana'] },
  mohanlal: { title: 'Drishyam', kind: 'film', alternates: ['Spadikam', 'Kireedam'] },
};

function famousFixed(name) {
  const key = name.toLowerCase().replace(/[^a-z]/g, '');
  if (FAMOUS_FIXED[key]) return FAMOUS_FIXED[key];
  // Only keys of 5+ letters fuzzy-match: one letter off a short name is a
  // different person far too often.
  for (const k of Object.keys(FAMOUS_FIXED)) {
    if (k.length >= 5 && Math.abs(k.length - key.length) <= 1 && editDistance(k, key) <= 1) return FAMOUS_FIXED[k];
  }
  return null;
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

async function bestKnownWork(name) {
  const fixed = famousFixed(name);
  if (fixed) return { ...fixed, alternates: [...fixed.alternates] };
  try {
    const parsed = await askWithSearch(
      FAMOUS_PROMPT +
        ' The name came from speech recognition and may be misspelled or lower-case (naslin, sharukh): ' +
        'work out who is meant and search their correctly spelled name.' +
        ' Search the web for the person first: your training ends at a cutoff and careers move on. ' +
        'If the person became famous through a recent breakout (the role that won the big award, broke the ' +
        'box office or made them a household name), that breakout IS their most famous work. But for ' +
        'someone already famous before it, do not swap their defining work for a newer one just ' +
        'because search results lean toward what is new.',
      name,
      // Always, unlike the movie lookup: left to choose, it skipped the
      // search for half-known names (Mikey Madison -> Better Things, not
      // Anora) and answered from stale memory. One name, one call per reveal.
      { forceSearch: true },
    );
    const found = normaliseFamous(parsed);
    if (found.title) return found;
  } catch (e) {
    console.log('famous search failed, falling back:', e && e.message ? e.message : e);
  }
  return bestKnownWorkOffline(name);
}

// The original lookup, no search.
async function bestKnownWorkOffline(name) {
  const body = {
    model: process.env.FAMOUS_MODEL || 'gpt-4o-mini',
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: FAMOUS_PROMPT },
      { role: 'user', content: name },
    ],
  };
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status}`);
  const json = await r.json();
  let parsed = {};
  try { parsed = JSON.parse(json.choices[0].message.content); } catch { parsed = {}; }
  return normaliseFamous(parsed);
}

function normaliseFamous(parsed) {
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  const alternates = Array.isArray(parsed.alternates)
    ? parsed.alternates.filter((a) => typeof a === 'string' && a.trim()).slice(0, 2)
    : [];
  return { title, kind: parsed.kind === 'tv' ? 'tv' : 'film', alternates };
}

// Which film or TV show a captured phrase refers to.
//
// Searches the web first. The model alone cannot name anything released after
// its training cutoff: "Bollywood blockbuster, Indian spy in Pakistan, Ranveer
// Singh" came back as War (2019, Hrithik Roshan) because Dhurandhar (Dec 2025)
// does not exist for it, and it answers with the nearest film it knows rather
// than admitting that. The search is the model's choice per input, so a plain
// title or nickname (DDLJ, K3G) still answers without one.
//
// Any failure or a slow search falls back to the old no-search lookup: a
// possibly dated answer beats "Not found" in front of a room.
const MOVIE_PROMPT =
  'Identify the film or television show the user means. It can be from any country and in any ' +
  'language: Hollywood, Bollywood, Tamil, Telugu, Malayalam, Kannada, Korean, Japanese, Spanish, ' +
  'French, anything. The input came from speech recognition or handwriting recognition, so it may ' +
  'be misheard, misspelled, phonetically spelled, partial, a nickname or abbreviation (DDLJ, LOTR, ' +
  'K3G), or a description ("the one where the ship sinks"). Work out what was meant. ' +
  'Answer JSON only: {"title": string, "kind": "film"|"tv", "year": number, "language": string, ' +
  '"alternates": [string, string]}. title is the name as it is commonly written in English-language ' +
  'listings: the English release title when that is how most people know it (Parasite, Spirited Away), ' +
  'otherwise the romanized original title (Dilwale Dulhania Le Jayenge, Kabhi Khushi Kabhie Gham, ' +
  'Manichitrathazhu). Proper capitalization, no year, no subtitle unless it is part of how everyone ' +
  'says it. alternates are the next two most likely intended works, most likely first. If the input ' +
  'is too vague to name any real film or show with reasonable confidence, answer {"title": ""}.';

// The Indian lean, a PREFERENCE like the song one (Shine, 2026-10-15):
// garbled words with no strong clue fell back to an English reading, so "show
// lay" came back Lay the Favorite instead of Sholay. A clearly named Hollywood
// film is still that film.
const MOVIE_INDIAN_LEAN =
  ' The audience is Indian, so the work is OFTEN Indian (Bollywood or a regional industry) but not ' +
  'always: a clearly named Hollywood or other film is exactly that film. When the words are garbled, ' +
  'partial or ambiguous, prefer the Indian reading: "show lay" is Sholay, "la gone" is Lagaan.';

const SEARCH_TIMEOUT_MS = 8000;

async function identifyWork(text, indian = false) {
  const lean = indian ? MOVIE_INDIAN_LEAN : '';
  try {
    const parsed = await askWithSearch(
      MOVIE_PROMPT + lean +
        ' Your own knowledge stops at your training cutoff and new films and shows come out every ' +
        'week. Search the web whenever the input describes a work rather than naming it, mentions ' +
        'anything recent ("last couple of years", "this year", "new"), or names a work you do not ' +
        'recognise. Skip the search only when the input plainly names a well-known older work.',
      text,
    );
    const found = normaliseWork(parsed);
    if (found.title) return found;
  } catch (e) {
    console.log('movie search failed, falling back:', e && e.message ? e.message : e);
  }
  return identifyWorkOffline(text, lean);
}

// One model call that may search the web, returning the JSON object it
// answers with. Throws on an HTTP error or after SEARCH_TIMEOUT_MS, so every
// caller can fall back to its no-search lookup.
async function askWithSearch(system, text, { forceSearch = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  try {
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: process.env.SEARCH_MODEL || 'gpt-4.1',
        temperature: 0,
        tools: [{ type: 'web_search' }],
        tool_choice: forceSearch ? 'required' : 'auto',
        input: [
          {
            role: 'system',
            content: system + ' Reply with the JSON object and nothing else: no prose, no markdown, no citations.',
          },
          { role: 'user', content: text },
        ],
      }),
    });
    if (!r.ok) throw new Error(`OpenAI ${r.status}`);
    const json = await r.json();
    const out = (json.output || [])
      .filter((o) => o.type === 'message')
      .flatMap((o) => o.content || [])
      .filter((c) => c.type === 'output_text')
      .map((c) => c.text)
      .join('');
    // Not response_format: the web search tool can still wrap the answer in a
    // sentence, so take the outermost braces rather than trusting the whole text.
    const i = out.indexOf('{');
    const j = out.lastIndexOf('}');
    if (i < 0 || j <= i) return {};
    try { return JSON.parse(out.slice(i, j + 1)); } catch { return {}; }
  } finally {
    clearTimeout(timer);
  }
}

// The original lookup, no search. gpt-4o rather than the mini model the
// famous-person lookup uses: it has to recognise a Malayalam film from a
// misheard fragment, and the larger model is far better outside Hollywood.
async function identifyWorkOffline(text, lean = '') {
  const body = {
    model: process.env.MOVIE_MODEL || 'gpt-4o',
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: MOVIE_PROMPT + lean },
      { role: 'user', content: text },
    ],
  };
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status}`);
  const json = await r.json();
  let parsed = {};
  try { parsed = JSON.parse(json.choices[0].message.content); } catch { parsed = {}; }
  return normaliseWork(parsed);
}

function normaliseWork(parsed) {
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  const alternates = Array.isArray(parsed.alternates)
    ? parsed.alternates.filter((a) => typeof a === 'string' && a.trim() && a.trim() !== title).slice(0, 2)
    : [];
  return {
    title,
    kind: parsed.kind === 'tv' ? 'tv' : 'film',
    year: Number.isFinite(parsed.year) ? parsed.year : undefined,
    language: typeof parsed.language === 'string' ? parsed.language : undefined,
    alternates,
  };
}

// Which real first names a keypad sequence spells.
//
// The letters under the keys are given to the model rather than assumed,
// and the length is stated, because both are the constraints that stop it
// answering with a name that does not actually fit. Verified again here
// afterwards: a model that returns a name of the wrong length has answered a
// different question, and passing that through would put a wrong name in
// front of a room.
async function namesForKeypad(digits) {
  const KEYS = { 2: 'ABC', 3: 'DEF', 4: 'GHI', 5: 'JKL', 6: 'MNO', 7: 'PQRS', 8: 'TUV', 9: 'WXYZ' };
  // Stated PER POSITION, not as a legend.
  //
  // The first version handed over "7=PQRS 7=PQRS 4=GHI 9=WXYZ 2=ABC" and asked
  // for names matching it. For 77492 -- Priya -- it answered "Sandy", three
  // times, which spells 72639. Applying a key map letter by letter is exactly
  // the kind of mechanical character work these models are worst at, and a
  // legend leaves the applying to them.
  //
  // Naming the allowed letters at each position turns it from a mapping task
  // into a constraint-satisfaction one, which is a question a language model
  // can actually answer.
  const spelled = digits
    .split('')
    .map((d, i) => `letter ${i + 1} is one of ${KEYS[d].split('').join('/')}`)
    .join(', ');
  const body = {
    // A stronger model than the film lookup uses, deliberately. This is
    // per-character constraint work, which mini demonstrably cannot do: it
    // answered Sandy for Priya's digits, then nothing at all.
    model: process.env.T9_MODEL || 'gpt-4o',
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          `List real human FIRST NAMES of exactly ${digits.length} letters where ${spelled}. ` +
          'Any culture, any origin. Check each letter against its rule before answering. ' +
          'Most common names first. Answer JSON only: {"names": [string]}. At most five. ' +
          'If nothing real fits every rule, answer {"names": []}. Never invent a name.',
      },
      { role: 'user', content: spelled },
    ],
  };
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status}`);
  const json = await r.json();
  let parsed = {};
  try { parsed = JSON.parse(json.choices[0].message.content); } catch { parsed = {}; }
  const raw = Array.isArray(parsed.names) ? parsed.names : [];

  // Checked against the keypad here, not taken on trust. A name of the wrong
  // length, or one whose letters do not map back to these digits, is an answer
  // to some other question.
  const keyFor = {};
  for (const [digit, letters] of Object.entries(KEYS)) {
    for (const letter of letters) keyFor[letter] = digit;
  }
  const fits = (name) => {
    const up = String(name || '').trim().toUpperCase();
    if (up.length !== digits.length) return false;
    for (let i = 0; i < up.length; i += 1) {
      if (keyFor[up[i]] !== digits[i]) return false;
    }
    return true;
  };
  const names = raw
    .filter(fits)
    .map((n) => String(n).trim())
    .map((n) => n[0].toUpperCase() + n.slice(1).toLowerCase())
    .slice(0, 5);
  return { names, raw, spelled };
}


// ── YouTube search ────────────────────────────────────────────────────
// One search.list call: 100 quota units out of a free 10,000 a day, so about a
// hundred reveals daily at no cost, and the quota resets at midnight Pacific.
//
// The key is restricted to this one API, so a leak costs the quota and nothing
// else. It never reaches the browser: the phone asks this endpoint, this
// endpoint asks Google.
// Seconds from an ISO-8601 duration. Only ever PT#H#M#S from this API.
function ytSeconds(d) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(d || ''));
  if (!m) return 0;
  return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
}

// Which of ten hits is actually the song.
//
// Taking items[0] on relevance alone put a meme clip -- "Michael Jackson
// #sadrap #sadrappers #cool", 15M views, seven hashtags -- on a spectator's
// phone while the real video sat in the up-next list at 1.5 BILLION views.
//
// Popularity is weighted at 2x the log because it is the strongest signal
// there is for "the canonical recording of this song", and it has to outrank
// the channel bonuses: at 1x, an Eagles "- Topic" live cut with 5M views beat
// the 929M one purely on the Topic bonus. Verified across seven songs, all
// returning the official video.
function scoreVideo(v, query) {
  const title = v.title || '';
  const channel = (v.channel || '').toLowerCase();
  let s = 2 * Math.log10(Math.max(v.views || 0, 1));

  if (/vevo$/.test(channel)) s += 4;          // the artist's own channel
  if (/- topic$/.test(channel)) s += 2;       // auto-generated official audio

  const qw = new Set((query.toLowerCase().match(/[a-z0-9]+/g) || []));
  const cw = (channel.match(/[a-z0-9]+/g) || []);
  if (cw.some((w) => qw.has(w))) s += 2;      // channel named in the query

  if ((title.match(/#/g) || []).length >= 2) s -= 8;
  if (/#shorts|\bshorts\b/i.test(title)) s -= 6;
  if (v.seconds && v.seconds < 70) s -= 6;    // a Short, not the song
  if (v.seconds && v.seconds > 900) s -= 4;   // a compilation or a full album
  if (/\b(reaction|react|review|tutorial|karaoke|sped up|slowed|8d audio)\b/i.test(title)) s -= 4;
  return s;
}

async function youtubeSearch(query) {
  const url = 'https://www.googleapis.com/youtube/v3/search'
    + '?part=snippet'
    + '&type=video'           // a channel or a playlist has no /watch?v= to open
    + '&maxResults=10'        // ten, so there is something to rank
    + '&q=' + encodeURIComponent(query)
    + '&key=' + encodeURIComponent(process.env.YOUTUBE_API_KEY);

  const r = await fetch(url);
  const data = await r.json().catch(() => null);

  if (!r.ok) {
    // Google states the reason in a shape worth surfacing verbatim: a quota
    // error and a bad key read identically as "it did not work" otherwise, and
    // they need opposite fixes.
    const reason = data && data.error && data.error.errors && data.error.errors[0]
      ? data.error.errors[0].reason : '';
    const message = data && data.error ? data.error.message : ('HTTP ' + r.status);
    if (reason === 'quotaExceeded') {
      return { error: 'YouTube daily search quota is used up. It resets at midnight Pacific.' };
    }
    return { error: 'YouTube: ' + message };
  }

  let items = (data && Array.isArray(data.items) ? data.items : [])
    .filter((it) => it && it.id && it.id.videoId)
    .map((it) => ({
      videoId: it.id.videoId,
      // YouTube titles carry HTML entities (&amp;, &#39;) because the API
      // returns them ready for a web page. This value is shown in the app and
      // spoken about out loud, so they have to come out.
      title: decodeEntities(String((it.snippet && it.snippet.title) || '')),
      channel: decodeEntities(String((it.snippet && it.snippet.channelTitle) || '')),
      views: 0,
      seconds: 0,
    }));

  if (!items.length) return { videoId: '', title: '', channel: '', alternates: [] };

  // One extra call, one quota unit against the search's hundred. Without the
  // view count there is nothing to separate the official video from a clip
  // that merely mentions the song.
  try {
    const ids = items.map((i) => i.videoId).join(',');
    const sr = await fetch('https://www.googleapis.com/youtube/v3/videos'
      + '?part=statistics,contentDetails&id=' + encodeURIComponent(ids)
      + '&key=' + encodeURIComponent(process.env.YOUTUBE_API_KEY));
    if (sr.ok) {
      const sd = await sr.json();
      const by = new Map();
      (sd && Array.isArray(sd.items) ? sd.items : []).forEach((v) => by.set(v.id, v));
      items.forEach((i) => {
        const v = by.get(i.videoId);
        if (!v) return;
        i.views = Number((v.statistics && v.statistics.viewCount) || 0);
        i.seconds = ytSeconds(v.contentDetails && v.contentDetails.duration);
      });
    }
  } catch (e) {
    // Ranking without view counts still beats taking the first row, so a
    // failure here degrades rather than breaks.
  }

  items = items
    .map((i) => ({ i, s: scoreVideo(i, query) }))
    .sort((a, b) => b.s - a.s)
    .map((x) => x.i);

  return {
    videoId: items[0].videoId,
    title: items[0].title,
    channel: items[0].channel,
    alternates: items.slice(1),
  };
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}
