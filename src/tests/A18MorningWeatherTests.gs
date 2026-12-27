function runA18MorningWeatherTests() {
  var results = { passes: [], failures: [] };
  var day = '2026-12-26';
  var key = 'morning-weather:' + day;
  function at(time) { return new Date(day + 'T' + time + ':00+09:00'); }
  function assert(ok, message) { if (!ok) throw new Error(message || 'Assertion failed'); }
  function test(name, callback) {
    try {
      callback();
      results.passes.push(name);
    } catch (error) {
      results.failures.push({ name: name, message: String(error.message || error) });
    }
  }
  function expect(code, callback) {
    try { callback(); } catch (error) {
      assert(error.code === code, String(error.code));
      return;
    }
    throw new Error('Expected ' + code);
  }
  function daily() {
    return { time: [day], weathercode: [63], temperature_2m_min: [1.9], temperature_2m_max: [7.4] };
  }
  function point(time, temp, symbol, six) {
    var data = { instant: { details: { air_temperature: temp } } };
    if (symbol) data.next_1_hours = { summary: { symbol_code: symbol } };
    if (six) data.next_6_hours = { summary: { symbol_code: six } };
    return { time: time, data: data };
  }
  function fetch(status, body, series, calls) {
    calls = calls || [];
    return WeatherClient.fetchTodayForecast({
      latitude: 1.234567, longitude: -2.30001, expectedDate: day,
      httpFetch: function(url, params) {
        calls.push({ url: url, params: params });
        if (status === 0 && calls.length === 1) throw new Error('offline');
        var met = calls.length === 2 && series;
        return {
          getResponseCode: function() { return met ? 200 : status; },
          getContentText: function() { return met ? JSON.stringify({ properties: { timeseries: series } }) : body; }
        };
      }
    });
  }
  test('Open-Meteo legacy code and rounded title', function() {
    var calls = [];
    var result = fetch(200, JSON.stringify({ daily: daily() }), null, calls);
    assert(calls.length === 1 && calls[0].url.indexOf('timezone=Asia%2FTokyo') > 0);
    assert(result.source === 'open-meteo' && result.code === 63);
    assert(WeatherClient.formatTitle(result) ===
      '今日の天気：雨 / 最高7° 最低2°');
  });
  var midnight = '2026-12-25T15:00:00Z';
  test('429 falls back immediately with rounded coordinates and JST boundaries', function() {
    var calls = [];
    var result = fetch(429, '', [
      point('2026-12-25T14:00:00Z', -20, 'thunder'),
      point(midnight, -3.2, 'clearsky_night', 'thunder'),
      point('2026-12-26T02:00:00Z', 5, null, 'heavysnowshowers_day'),
      point('2026-12-26T14:00:00Z', 7.1, 'heavyrain'),
      point('2026-12-26T15:00:00Z', 30, 'thunder')
    ], calls);
    assert(calls.length === 2 && calls[0].url.indexOf('https://api.open-meteo.com/') === 0);
    assert(calls[1].url === 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=1.2346&lon=-2.3000');
    assert(calls[1].params.headers['User-Agent'] === 'personal-ai-partner/1.0 https://github.com/rggpix976/personal-ai-partner');
    assert(result.source === 'metno' && result.code === -1 && result.date === day);
    assert(result.tempMinC === -3.2 && result.tempMaxC === 7.1 && result.label === '大雪');
  });
  test('Invalid primary data falls back and thunder takes priority', function() {
    var d = daily();
    d.temperature_2m_min = [null];
    var result = fetch(200, JSON.stringify({ daily: d }), [
      point(midnight, 0, 'rainshowersandthunder_night'), point('2026-12-26T01:00:00Z', 1, 'snow')
    ]);
    assert(result.label === '雷' && result.source === 'metno');
  });
  test('Transport failure falls back and unknown symbols are neutral', function() {
    assert(fetch(0, '', [point(midnight, 0, 'unrecognized')]).label === '天気不明');
  });
  test('Broken JSON falls back to a six-hour forecast', function() {
    assert(fetch(200, '{', [point(midnight, 0, null, 'partlycloudy_day')]).label === '晴れ時々くもり');
  });
  test('MET Norway requires a forecast for the requested day', function() {
    expect('WEATHER_BAD_RESPONSE', function() { fetch(429, '', [point('2026-12-26T15:00:00Z', 1, 'rain')]); });
  });
  test('MET Norway rejects invalid temperatures', function() {
    [null, -81, 66].forEach(function(temp) {
      expect('WEATHER_BAD_RESPONSE', function() { fetch(429, '', [point(midnight, temp, 'rain')]); });
    });
  });
  test('Modern weather code and unknown label', function() {
    var d = daily();
    d.weather_code = [73];
    assert(WeatherClient.parseForecast({ daily: d }).label === '雪');
    assert(WeatherClient.labelForCode(4) === '天気不明');
  });
  test('HTTP failure', function() {
    var calls = [];
    expect('WEATHER_TEMPORARY_FAILURE', function() { fetch(503, '', null, calls); });
    assert(calls.length === 2);
  });
  test('Broken JSON', function() {
    expect('WEATHER_BAD_RESPONSE', function() { fetch(200, '{'); });
  });
  test('Missing daily fields', function() {
    expect('WEATHER_BAD_RESPONSE', function() { fetch(200, '{}'); });
  });
  test('Wrong forecast date', function() {
    expect('WEATHER_BAD_RESPONSE', function() { WeatherClient.parseForecast({ daily: daily() }, '2026-12-25'); });
  });
  test('Invalid code', function() {
    var d = daily();
    d.weathercode = [100];
    expect('WEATHER_BAD_RESPONSE', function() { WeatherClient.parseForecast({ daily: d }); });
  });
  test('Inverted temperatures', function() {
    var d = daily();
    d.temperature_2m_min = [8];
    expect('WEATHER_BAD_RESPONSE', function() { WeatherClient.parseForecast({ daily: d }); });
  });

  function scenario(name, check) {
    test(name, function() {
      var h = {
        config: { ENABLED: true, LATITUDE: 0, LONGITUDE: 0, TIME: '07:00' },
        inserts: 0, mails: 0, calls: 0, logs: [], time: '07:00'
      };
      var originals = {};
      var mocks = {
        ConfigRepository: { getByKey: function(k) {
          var suffix = k.replace('MORNING_WEATHER_', '');
          var type = suffix === 'TIME' ? 'time' : suffix === 'ENABLED' ? 'bool' : 'float';
          return { type: type, value: h.config[suffix] };
        } },
        LockManager: { withScriptLock: function(label, fn) { return fn(); } },
        AppLogger: { writeDebugLog: function(level, source, reason) { h.logs.push(reason); } },
        SheetRepository: {
          getEventByDedupeKey: function(k) { assert(k === key); return h.event; },
          getActiveEventByDedupeKey: function() { return null; },
          insertEvent: function(e) { h.inserts++; h.event = e; },
          getEventById: function() { return h.event; },
          updateEvent: function(id, patch) { Object.assign(h.event, patch); },
          getProactiveMarkerByDedupeKey: function() { return h.marker; },
          appendConversation: function(m) { assert(!h.marker); h.marker = m; return m; },
          updateConversationMessage: function(id, patch) { Object.assign(h.marker, patch); },
          incrementUsageDaily: function() {}
        },
        PropertiesService: { getScriptProperties: function() {
          return { getProperty: function() { return 'owner@example.com'; } };
        } },
        GmailNotifier: {
          getRemainingQuota: function() { return 1; },
          send: function(to, title, body) {
            assert(h.marker.status === 'accepted');
            h.mails++;
            h.title = title;
            h.body = body;
            if (h.timeout) throw createAppError('MAIL_SEND_FAILED', 'Timeout');
          }
        },
        WeatherClient: {
          formatTitle: WeatherClient.formatTitle,
          fetchTodayForecast: function() {
            h.calls++;
            if (h.afterFetch) h.time = h.afterFetch;
            if (h.failure) throw createAppError(h.failure, 'Forecast unavailable');
            return { label: '雨', tempMinC: 2, tempMaxC: 7 };
          }
        },
        CharacterProactiveContextService: {
          build: function() {
            if (!h.line) throw new Error('Generation unavailable');
            return {};
          },
          classificationSignals: function() { return {}; }
        },
        CharacterProactiveGeminiAdapter: { createWeatherSession: function(forecast) {
          h.forecast = forecast;
          return { getUsage: function() { return {}; } };
        } },
        CharacterOutputCoordinator: { approve: function() {
          return { artifact: { payload: { body: h.line } } };
        } },
        CharacterSinkAdapter: { deliver: function(options) {
          return options.write(options.artifact.payload, options.artifact);
        } }
      };
      h.schedule = function(t) { return MorningWeatherService.schedule(at(t)); };
      h.run = function() {
        h.event.status = 'PROCESSING';
        h.event.lockedBy = 'worker';
        return MorningWeatherService.process(h.event, function() { return at(h.time); });
      };
      Object.keys(mocks).forEach(function(k) {
        originals[k] = globalThis[k];
        globalThis[k] = mocks[k];
      });
      try { check(h); } finally {
        Object.keys(mocks).forEach(function(k) { globalThis[k] = originals[k]; });
      }
    });
  }
  scenario('Custom start and noon boundary', function(h) {
    h.config.TIME = '08:00';
    h.schedule('07:59');
    h.schedule('12:00');
    h.schedule('16:00');
    assert(!h.inserts);
    h.schedule('11:59');
    assert(h.inserts === 1);
  });
  scenario('Quiet hours bypass and no proactive state reads', function(h) {
    h.config.TIME = '05:00';
    h.time = '05:00';
    h.schedule('05:00');
    assert(h.event.dedupeKey === key && Object.keys(h.event.payload).length === 2);
    assert(h.run().sent);
  });
  scenario('Dedupe includes terminal events', function(h) {
    h.schedule('07:00');
    h.schedule('07:15');
    h.event.status = 'DONE';
    h.schedule('08:00');
    assert(h.inserts === 1);
  });
  scenario('Disabled or missing coordinates', function(h) {
    h.config.ENABLED = false;
    h.schedule('07:00');
    h.config.ENABLED = true;
    h.config.LATITUDE = null;
    h.schedule('07:00');
    assert(!h.inserts);
  });
  scenario('Invalid coordinates logged', function(h) {
    h.config.LONGITUDE = -181;
    h.schedule('07:00');
    assert(!h.inserts && h.logs.indexOf('WEATHER_LOCATION_INVALID') >= 0);
  });
  scenario('Fallback and completed replay', function(h) {
    h.schedule('07:00');
    h.run();
    h.run();
    assert(h.mails === 1 && h.title === '今日の天気：雨 / 最高7° 最低2°');
    assert(h.body === h.title + '\n' + MorningWeatherService.fallbackGreeting);
    assert(h.marker.messageType === 'proactive' && h.marker.status === 'completed');
  });
  scenario('Character greeting receives forecast', function(h) {
    h.line = 'おはよう、今日は傘を持っていこうね。';
    h.schedule('07:00');
    h.run();
    assert(h.forecast.tempMaxC === 7 && h.body === h.title + '\n' + h.line);
  });
  scenario('Invented numbers rejected', function(h) {
    h.line = '今日は３０度だよ';
    h.schedule('07:00');
    h.run();
    assert(h.body.indexOf(h.line) < 0);
  });
  scenario('Ambiguous mail failure never replays', function(h) {
    h.timeout = true;
    h.schedule('07:00');
    expect('MAIL_SEND_FAILED', h.run);
    h.run();
    assert(h.mails === 1 && h.marker.status === 'accepted');
  });
  scenario('Window expires while fetching', function(h) {
    h.schedule('11:59');
    h.time = '11:59';
    h.afterFetch = '12:00';
    assert(h.run().reason === 'WEATHER_WINDOW_EXPIRED' && !h.mails && !h.marker);
  });
  scenario('Fallback audit distinguishes fixed text from unapproved output', function(h) {
    h.schedule('07:00');
    h.run();
    h.event.status = 'DONE';
    var row = {
      role: 'system', message_type: 'proactive', request_id: key, status: 'completed',
      proactive_origin_event_id: h.event.eventId, text: h.body, proactive_subject: h.title
    };
    function unsafe() {
      return ImmersionSafetyAuditService.__test.inspectRows({
        events: [h.event], conversations: [row]
      }).unsafePersistedOrSent.total;
    }
    assert(unsafe() === 0);
    row.text += 'extra';
    assert(unsafe() > 0);
  });
  scenario('Forecast retries exceed five attempts and expire at noon', function(h) {
    h.schedule('07:00');
    h.failure = 'WEATHER_BAD_RESPONSE';
    h.event.attemptCount = 6;
    expect(h.failure, h.run);
    var error = createAppError(h.failure, 'Forecast unavailable');
    var decision = RetryPolicy.getRetryDecision(error, 7, at('08:30'), h.event);
    assert(decision.retryAfterMs === 900000);
    QueueService.markRetry(h.event.eventId, error, decision.nextAttemptAt, 'worker');
    assert(h.event.status === 'RETRY_WAIT' && h.event.attemptCount === 7);
    assert(RetryPolicy.getRetryDecision(error, 8, at('11:55'), h.event).retryAfterMs === 300000);
    h.time = '12:00';
    var result = h.run();
    QueueService.markDone(h.event.eventId, result, 'worker');
    assert(h.event.status === 'DONE' && result.reason === 'WEATHER_WINDOW_EXPIRED');
    assert(!h.mails && h.calls === 1);
  });
  return results;
}
