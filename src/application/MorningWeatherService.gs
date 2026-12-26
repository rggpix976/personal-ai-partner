var MorningWeatherService = (function() {
  var TYPE = 'MORNING_WEATHER_SEND';
  var GREETING = 'おはようございます。今日の天気をお知らせします。';

  function skip_(reason) {
    AppLogger.writeDebugLog('INFO', 'morningWeather', reason, {});
    return { sent: false, skipped: true, reason: reason };
  }

  function config_(suffix, type) {
    var entry = ConfigRepository.getByKey('MORNING_WEATHER_' + suffix);
    if (!entry || entry.type !== type || entry.value == null ||
        (entry.rawValue != null && !String(entry.rawValue).trim())) {
      return null;
    }
    return entry.value;
  }

  function settings_(now, targetDate) {
    var iso = toIsoStringInTokyo(now);
    var date = iso.slice(0, 10);
    var time = iso.slice(11, 16);
    if ((targetDate && targetDate !== date) || time >= '12:00') {
      return targetDate ? skip_('WEATHER_WINDOW_EXPIRED') : null;
    }
    try {
      if (config_('ENABLED', 'bool') !== true) {
        return null;
      }
      var start = config_('TIME', 'time');
      if (!start || start >= '12:00') {
        return skip_('WEATHER_TIME_INVALID');
      }
      if (time < start) {
        return null;
      }
      var lat = config_('LATITUDE', 'float');
      var lon = config_('LONGITUDE', 'float');
      if (lat == null || lon == null) {
        return skip_('WEATHER_LOCATION_MISSING');
      }
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return skip_('WEATHER_LOCATION_INVALID');
      }
      return { latitude: lat, longitude: lon, expectedDate: date };
    } catch (ignored) {
      return skip_('WEATHER_CONFIG_INVALID');
    }
  }

  function schedule(now) {
    var settings = settings_(now);
    if (!settings || settings.skipped) {
      return settings;
    }
    var iso = toIsoStringInTokyo(now);
    return QueueService.enqueue({
      eventType: TYPE,
      createdAt: iso,
      payload: { targetDate: settings.expectedDate, requestedAt: iso }
    });
  }

  function greeting_(forecast, iso) {
    var session;
    try {
      var context = CharacterProactiveContextService.build({ currentTime: iso });
      session = CharacterProactiveGeminiAdapter.createWeatherSession(forecast);
      var approval = CharacterOutputCoordinator.approve({
        context: context,
        surface: 'PROACTIVE_AI',
        classificationSignals: CharacterProactiveContextService.classificationSignals(context),
        generate: session.generate,
        rewrite: session.rewrite,
        verifierFn: session.verify,
        metricEmitter: session.emitMetric
      });
      return CharacterSinkAdapter.deliver({
        artifact: approval.artifact,
        expectedSurface: 'PROACTIVE_AI',
        context: approval.classifiedContext,
        metricEmitter: session.emitMetric,
        write: function(payload, artifact) {
          var body = payload.body;
          ensure(body && body.trim() && body.length <= 90 &&
            !/[0-9０-９°℃]|[〇零一二三四五六七八九十百]+度/.test(body),
            'CHARACTER_OUTPUT_BLOCKED', 'Invalid weather greeting.');
          var fields = {};
          APP_CONSTANTS.CHARACTER.APPROVAL_FIELDS.forEach(function(key) {
            fields[key] = artifact[key];
          });
          return { body: body, approval: fields };
        }
      });
    } catch (ignored) {
      AppLogger.writeDebugLog('WARN', 'morningWeather', 'WEATHER_GREETING_FALLBACK', {});
      return { body: GREETING, approval: null };
    } finally {
      if (session) {
        ProactiveMessageService.recordCharacterUsageBestEffort(iso, session.getUsage());
      }
    }
  }

  function process(event, clock) {
    clock = clock || function() { return new Date(); };
    var date = event.payload.targetDate;
    var key = 'morning-weather:' + date;
    ensure(Validators.isDateString(date) && event.dedupeKey === key,
      'STORAGE_DATA_CORRUPTED', 'Invalid weather event identity.');
    var settings = settings_(clock(), date);
    if (!settings || settings.skipped) {
      return settings || skip_('WEATHER_DISABLED_OR_EARLY');
    }
    if (SheetRepository.getProactiveMarkerByDedupeKey(key, event.eventId)) {
      return skip_('WEATHER_ALREADY_CLAIMED');
    }
    var forecast = WeatherClient.fetchTodayForecast(settings);
    var title = WeatherClient.formatTitle(forecast);
    var greeting = greeting_(forecast, toIsoStringInTokyo(clock()));
    var text = title + '\n' + greeting.body;
    var owner = PropertiesService.getScriptProperties().getProperty(APP_CONSTANTS.PROPERTY_KEYS.OWNER_EMAIL);
    Validators.assertOwnerEmail(owner);
    if (GmailNotifier.getRemainingQuota() <= 0) {
      return skip_('MAIL_QUOTA_EXHAUSTED');
    }

    // Persist the claim before calling the mail provider. A provider timeout can mean
    // delivery succeeded, so even an unresolved claim prevents a second send.
    var marker = LockManager.withScriptLock('morning-weather-claim', function() {
      var current = SheetRepository.getEventById(event.eventId);
      ensure(current && current.status === 'PROCESSING' && current.lockedBy &&
        current.lockedBy === event.lockedBy && current.eventType === TYPE &&
        current.dedupeKey === key && current.payload.targetDate === date,
        'QUEUE_LOCK_BUSY', 'Weather lease lost.', { reason: 'QUEUE_LEASE_MISMATCH' });
      if (SheetRepository.getProactiveMarkerByDedupeKey(key, event.eventId)) {
        return skip_('WEATHER_ALREADY_CLAIMED');
      }
      var latest = settings_(clock(), date);
      if (!latest || latest.skipped || latest.latitude !== settings.latitude ||
          latest.longitude !== settings.longitude) {
        return latest && latest.skipped ? latest : skip_('WEATHER_SETTINGS_CHANGED');
      }
      return SheetRepository.appendConversation({
        messageId: generateUuidV4(), requestId: key, createdAt: toIsoStringInTokyo(clock()),
        role: 'system', messageType: 'proactive', text: text, status: 'accepted',
        proactiveSubject: title, proactiveOriginEventId: event.eventId,
        characterApproval: greeting.approval
      });
    });
    if (marker.skipped) {
      return marker;
    }
    if (toIsoStringInTokyo(clock()) >= date + 'T12:00:00') {
      SheetRepository.updateConversationMessage(marker.messageId, {
        status: 'failed', error: { code: 'WEATHER_WINDOW_EXPIRED' }
      });
      return skip_('WEATHER_WINDOW_EXPIRED');
    }
    GmailNotifier.send(owner, title, text);
    LockManager.withScriptLock('morning-weather-complete', function() {
      SheetRepository.updateConversationMessage(marker.messageId, { status: 'completed', error: null });
      SheetRepository.incrementUsageDaily(date, { mailRecipients: 1 });
    });
    return { sent: true, messageId: marker.messageId };
  }

  return { schedule: schedule, process: process, fallbackGreeting: GREETING };
})();
