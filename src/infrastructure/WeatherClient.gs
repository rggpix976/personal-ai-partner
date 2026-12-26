/**
 * WeatherClient.gs — 朝の天気統合の試作（2026-12-26）
 *
 * Open-Meteo（合言葉不要）から今日の天気・最高／最低気温を取得するだけの部品。
 * 送信・予約・生成は一切しない。推しアプリ本体へ入れる時は
 * src/infrastructure/WeatherClient.gs として置く想定。
 *
 * 本体へ入れる時に必要な追加作業:
 * - Errors.gs に WEATHER_TEMPORARY_FAILURE / WEATHER_BAD_RESPONSE の定義を足す
 * - Constants.gs の CONFIG_DEFAULTS に場所・時刻などの設定を足す
 *   （緯度経度は個人の場所なので、公開版の初期値に実在の自宅座標を入れない）
 */
var WeatherClient = (function() {
  var API_BASE_URL = 'https://api.open-meteo.com/v1/forecast';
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
   * { date, code, label, tempMinC, tempMaxC } に整える。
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

    var code = Number(codes[0]);
    var tempMaxC = Number(maxes[0]);
    var tempMinC = Number(mins[0]);
    if (!isFinite(code) || Math.floor(code) !== code || code < 0 || code > 99) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather code is invalid.');
    }
    if (!isFinite(tempMaxC) || !isFinite(tempMinC) ||
        tempMinC < -80 || tempMaxC > 65 || tempMinC > tempMaxC) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather temperatures are invalid.');
    }

    return {
      date: date,
      code: code,
      label: labelForCode_(code),
      tempMinC: tempMinC,
      tempMaxC: tempMaxC
    };
  }

  /**
   * 今日の予報を取得する。
   * options: { latitude, longitude, expectedDate, httpFetch }
   * httpFetch はテスト用。省略時は UrlFetchApp.fetch を使う。
   */
  function fetchTodayForecast(options) {
    options = options || {};
    var url = buildForecastUrl_(options.latitude, options.longitude);
    var httpFetch = options.httpFetch || function(targetUrl, params) {
      return UrlFetchApp.fetch(targetUrl, params);
    };

    var response;
    try {
      response = httpFetch(url, {
        method: 'get',
        muteHttpExceptions: true
      });
    } catch (ignoredTransportError) {
      fail_('WEATHER_TEMPORARY_FAILURE', 'Weather request failed.');
    }

    var status = Number(response.getResponseCode());
    if (status < 200 || status >= 300) {
      fail_('WEATHER_TEMPORARY_FAILURE', 'Weather request returned HTTP ' + status + '.');
    }

    var payload;
    try {
      payload = JSON.parse(response.getContentText());
    } catch (ignoredParseError) {
      fail_('WEATHER_BAD_RESPONSE', 'Weather response is not valid JSON.');
    }
    return parseForecast_(payload, options.expectedDate);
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
