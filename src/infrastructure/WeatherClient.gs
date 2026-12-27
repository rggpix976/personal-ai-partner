/** 朝の予報を Open-Meteo、失敗時は MET Norway から取得する。 */
var WeatherClient = (function() {
  var API_BASE_URL = 'https://api.open-meteo.com/v1/forecast';
  var MET_URL = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';
  var MET_AGENT = 'personal-ai-partner/1.0 https://github.com/rggpix976/personal-ai-partner';
  var TIME_ZONE = 'Asia/Tokyo';

  // WMO weather code → 素の日本語ラベル（口調は生成側の仕事なので、ここは中立に）
  var LABELS = {
    0: '快晴',
    1: '晴れ',
    2: '晴れ時々くもり',
    3: 'くもり',
    45: '霧',
    48: '霧',
    51: '霧雨',
    53: '霧雨',
    55: '霧雨',
    56: '着氷性の霧雨',
    57: '着氷性の霧雨',
    61: '小雨',
    63: '雨',
    65: '強い雨',
    66: '着氷性の雨',
    67: '着氷性の雨',
    71: '小雪',
    73: '雪',
    75: '大雪',
    77: '霧雪',
    80: 'にわか雨',
    81: 'にわか雨',
    82: '激しいにわか雨',
    85: 'にわか雪',
    86: '強いにわか雪',
    95: '雷雨',
    96: '雷雨（ひょうを伴う）',
    99: '雷雨（ひょうを伴う）'
  };

  function fail_(code, message) {
    if (typeof createAppError === 'function') {
      throw createAppError(code, message);
    }
    var error = new Error(message);
    error.code = code;
    throw error;
  }

  function assertCoordinate_(value, min, max, name) {
    var number = Number(value);
    if (!isFinite(number) || number < min || number > max) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather ' + name + ' is invalid.');
    }
    return number;
  }

  function buildForecastUrl_(latitude, longitude) {
    var lat = assertCoordinate_(latitude, -90, 90, 'latitude');
    var lon = assertCoordinate_(longitude, -180, 180, 'longitude');
    return API_BASE_URL +
      '?latitude=' + encodeURIComponent(String(lat)) +
      '&longitude=' + encodeURIComponent(String(lon)) +
      // weathercode は今の daily-weather-ntfy で動作確認済みのパラメータ名
      '&daily=weathercode,temperature_2m_max,temperature_2m_min' +
      '&timezone=' + encodeURIComponent(TIME_ZONE) +
      '&forecast_days=1';
  }

  function labelForCode_(code) {
    return LABELS[code] || '天気不明';
  }

  /**
   * Open-Meteo の応答（パース済みオブジェクト）を検証して、
   * { date, code, label, tempMinC, tempMaxC, source } に整える。
   * expectedDate（'YYYY-MM-DD'）を渡すと、その日の予報でなければ失敗にする。
   */
  function parseForecast_(payload, expectedDate) {
    var daily = payload && payload.daily;
    if (!daily || !Array.isArray(daily.time) || daily.time.length < 1) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather response has no daily forecast.');
    }
    // 旧パラメータ名 weathercode にも一応対応する
    var codes = daily.weather_code || daily.weathercode;
    var maxes = daily.temperature_2m_max;
    var mins = daily.temperature_2m_min;
    if (!Array.isArray(codes) || !Array.isArray(maxes) || !Array.isArray(mins)) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather response is missing daily fields.');
    }

    var date = String(daily.time[0] || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather forecast date is invalid.');
    }
    if (expectedDate && date !== String(expectedDate)) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather forecast is not for the expected date.');
    }

    var code = codes[0];
    var tempMaxC = maxes[0];
    var tempMinC = mins[0];
    if (typeof code !== 'number' || typeof tempMaxC !== 'number' || typeof tempMinC !== 'number') {
      fail_('WEATHER_BAD_RESPONSE', 'Weather daily values must be numbers.');
    }
    if (!isFinite(code) || Math.floor(code) !== code || code < 0 || code > 99) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather code is invalid.');
    }
    if (!isFinite(tempMaxC) || !isFinite(tempMinC) ||
        tempMinC < -80 || tempMaxC > 65 || tempMinC > tempMaxC) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather temperatures are invalid.');
    }

    return {
      source: 'open-meteo',
      date: date,
      code: code,
      label: labelForCode_(code),
      tempMinC: tempMinC,
      tempMaxC: tempMaxC
    };
  }

  // 後ろのラベルほど優先する。昼夜・極夜の区別は日別の表示には使わない。
  var MET_CONDITIONS = [
    [/^clearsky$/, '快晴'],
    [/^fair$/, '晴れ'],
    [/^partlycloudy$/, '晴れ時々くもり'],
    [/^cloudy$/, 'くもり'],
    [/^fog$/, '霧'],
    [/^drizzle$/, '霧雨'],
    [/^lightrain(showers)?$/, '小雨'],
    [/^rain(showers)?$/, '雨'],
    [/^heavyrain(showers)?$/, '強い雨'],
    [/^(light|heavy)?sleet(showers)?$/, 'みぞれ'],
    [/^lightsnow(showers)?$/, '小雪'],
    [/^snow(showers)?$/, '雪'],
    [/^heavysnow(showers)?$/, '大雪'],
    [/^(thunder|(lights?|heavy)?(rain|snow|sleet)(showers)?andthunder)$/, '雷']
  ];

  function metRank_(symbol) {
    var code = symbol.replace(/_(day|night|polartwilight)$/, '');
    return MET_CONDITIONS.findIndex(function(condition) { return condition[0].test(code); });
  }

  function parseMetForecast_(payload, expectedDate) {
    var series = payload && payload.properties && payload.properties.timeseries;
    if (!Array.isArray(series)) {
      fail_('WEATHER_BAD_RESPONSE', 'MET Norway timeseries is missing.');
    }
    var date = expectedDate || Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd');
    var min = Infinity;
    var max = -Infinity;
    var rank = -1;
    series.forEach(function(entry) {
      var time = entry && entry.time;
      if (typeof time !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$/.test(time) || !isFinite(Date.parse(time))) {
        fail_('WEATHER_BAD_RESPONSE', 'MET Norway forecast time is invalid.');
      }
      if (Utilities.formatDate(new Date(time), TIME_ZONE, 'yyyy-MM-dd') !== date) return;
      var data = entry.data || {};
      var details = data.instant && data.instant.details;
      var temp = details && details.air_temperature;
      if (typeof temp !== 'number' || !isFinite(temp) || temp < -80 || temp > 65) {
        fail_('WEATHER_BAD_RESPONSE', 'MET Norway temperature is invalid.');
      }
      min = Math.min(min, temp);
      max = Math.max(max, temp);
      var one = data.next_1_hours && data.next_1_hours.summary;
      var six = data.next_6_hours && data.next_6_hours.summary;
      var symbol = (one && one.symbol_code) || (six && six.symbol_code);
      if (typeof symbol !== 'string' || !symbol) {
        fail_('WEATHER_BAD_RESPONSE', 'MET Norway weather symbol is missing.');
      }
      rank = Math.max(rank, metRank_(symbol));
    });
    if (min > max) {
      fail_('WEATHER_BAD_RESPONSE', 'MET Norway has no forecast for the expected date.');
    }
    var label = rank < 0 ? '天気不明' : MET_CONDITIONS[rank][1];
    return { date: date, code: -1, label: label, tempMinC: min, tempMaxC: max, source: 'metno' };
  }

  function fetchJson_(httpFetch, url, headers) {
    var params = { method: 'get', muteHttpExceptions: true };
    if (headers) params.headers = headers;
    var response;
    var status;
    try {
      response = httpFetch(url, params);
      status = Number(response.getResponseCode());
    } catch (ignoredTransportError) {
      fail_('WEATHER_TEMPORARY_FAILURE', 'Weather request failed.');
    }

    if (!isFinite(status) || status < 200 || status >= 300) {
      fail_('WEATHER_TEMPORARY_FAILURE', 'Weather request returned HTTP ' + status + '.');
    }

    try {
      return JSON.parse(response.getContentText());
    } catch (ignoredParseError) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather response is not valid JSON.');
    }
  }

  function fetchTodayForecast(options) {
    options = options || {};
    var url = buildForecastUrl_(options.latitude, options.longitude);
    var httpFetch = options.httpFetch || function(targetUrl, params) {
      return UrlFetchApp.fetch(targetUrl, params);
    };
    try {
      return parseForecast_(fetchJson_(httpFetch, url), options.expectedDate);
    } catch (error) {
      if (error.code !== 'WEATHER_TEMPORARY_FAILURE' && error.code !== 'WEATHER_BAD_RESPONSE') throw error;
    }
    var metUrl = MET_URL + '?lat=' + Number(options.latitude).toFixed(4) +
      '&lon=' + Number(options.longitude).toFixed(4);
    return parseMetForecast_(fetchJson_(httpFetch, metUrl, { 'User-Agent': MET_AGENT }), options.expectedDate);
  }

  /** タイトル／件名に入れる、機械的に決まる天気の行。 */
  function formatTitle(forecast) {
    return '今日の天気：' + forecast.label +
      ' / 最高' + Math.round(forecast.tempMaxC) + '°' +
      ' 最低' + Math.round(forecast.tempMinC) + '°';
  }

  return {
    fetchTodayForecast: fetchTodayForecast,
    parseForecast: parseForecast_,
    formatTitle: formatTitle,
    labelForCode: labelForCode_
  };
})();
