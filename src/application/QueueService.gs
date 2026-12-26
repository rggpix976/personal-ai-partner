var QueueService = (function() {
  var DEFAULTS = Object.freeze({
    batchSize: 3,
    staleMinutes: 15,
    maxAttempts: 5
  });
  var LEASE_TOKEN_PREFIX = 'queue-lease:v1:';

  function enqueue(event) {
    return LockManager.withScriptLock('queue-enqueue', function() {
      var normalized = normalizeEventForInsert_(event);
      // A completed or dead weather event also owns its calendar day.
      if (normalized.eventType === 'MORNING_WEATHER_SEND') {
        var prior = SheetRepository.getEventByDedupeKey(normalized.dedupeKey);
        if (prior) {
          return prior;
        }
      }
      var existing = normalized.eventType === 'DIARY_GENERATE'
        ? findActiveDiaryEventByDateWithoutLock_(normalized.payload.diaryDate)
        : SheetRepository.getActiveEventByDedupeKey(normalized.dedupeKey);
      if (existing) {
        return existing;
      }
      SheetRepository.insertEvent(normalized);
      return normalized;
    });
  }

  function claimBatch(limit, workerId, now) {
    return claimBatchInternal_(null, limit, workerId, now);
  }

  function claimBatchByType(eventType, limit, workerId, now) {
    Validators.assertEnum(
      eventType,
      APP_CONSTANTS.EVENT_TYPES,
      'eventType'
    );
    return claimBatchInternal_(eventType, limit, workerId, now);
  }

  function claimEventById(eventType, eventId, workerId, now) {
    var expectedClaimFingerprint =
      arguments.length > 4 ? arguments[4] : null;
    Validators.assertEnum(
      eventType,
      APP_CONSTANTS.EVENT_TYPES,
      'eventType'
    );
    Validators.assertUuidV4(eventId, 'eventId');
    var normalizedWorkerId = String(workerId || '').trim();
    ensure(
      normalizedWorkerId !== '',
      'VALIDATION_REQUEST_INVALID',
      'workerId is required.'
    );
    var claimTime = normalizeNow_(now);
    return LockManager.withScriptLock(
      'queue-claim-event',
      function() {
        var event = SheetRepository.getEventById(eventId);
        ensure(
          event && event.eventType === eventType,
          'STORAGE_DATA_CORRUPTED',
          'The requested release-test queue event is missing or has the wrong type.'
        );
        if (
          expectedClaimFingerprint &&
          !matchesExpectedClaimFingerprint_(
            event,
            expectedClaimFingerprint
          )
        ) {
          return null;
        }
        if (
          expectedClaimFingerprint &&
          expectedClaimFingerprint.requireExclusiveActive &&
          !isExclusiveActiveClaimTarget_(event.eventId)
        ) {
          return null;
        }
        if (
          expectedClaimFingerprint &&
          Object.prototype.hasOwnProperty.call(
            expectedClaimFingerprint,
            'lastMemoryCursor'
          ) &&
          !matchesExpectedMemoryCursor_(
            expectedClaimFingerprint.lastMemoryCursor
          )
        ) {
          return null;
        }
        if (!isClaimableAt_(event, claimTime)) {
          return null;
        }
        var leaseToken = createLeaseToken_();
        SheetRepository.updateEvent(event.eventId, {
          status: 'PROCESSING',
          lockedAt: claimTime,
          lockedBy: leaseToken,
          updatedAt: claimTime
        });
        return SheetRepository.getEventById(event.eventId);
      }
    );
  }

  function matchesExpectedClaimFingerprint_(
    event,
    fingerprint
  ) {
    var payload = event && event.payload;
    return Boolean(
      fingerprint &&
      payload &&
      event.status === fingerprint.status &&
      Number(event.attemptCount) ===
        fingerprint.attemptCount &&
      (event.nextAttemptAt || null) ===
        (fingerprint.nextAttemptAt || null) &&
      (event.lockedAt || null) ===
        (fingerprint.lockedAt || null) &&
      (event.lockedBy || null) ===
        (fingerprint.lockedBy || null) &&
      event.dedupeKey === fingerprint.dedupeKey &&
      payload.firstMessageId === fingerprint.firstMessageId &&
      payload.lastMessageId === fingerprint.lastMessageId &&
      Array.isArray(payload.sourceMessageIds) &&
      Array.isArray(fingerprint.sourceMessageIds) &&
      JSON.stringify(payload.sourceMessageIds) ===
        JSON.stringify(fingerprint.sourceMessageIds) &&
      payload.requestedAt === fingerprint.requestedAt &&
      payload.characterRuntimeMode ===
        fingerprint.characterRuntimeMode &&
      JSON.stringify(payload.characterBinding) ===
        fingerprint.characterBindingJson
    );
  }

  function isExclusiveActiveClaimTarget_(eventId) {
    var activeStatuses = {
      PENDING: true,
      PROCESSING: true,
      RETRY_WAIT: true
    };
    var activeEvents = (SheetRepository.listEvents() || [])
      .filter(function(event) {
        return event && activeStatuses[event.status];
      });
    return activeEvents.length === 1 &&
      activeEvents[0].eventId === eventId;
  }

  function matchesExpectedMemoryCursor_(expectedCursor) {
    var state = SheetRepository.getUserState();
    if (!state) {
      return false;
    }
    return (state.last_memory_cursor || null) ===
      (expectedCursor || null);
  }

  function isClaimableAt_(event, claimTime) {
    var nowTime = getIsoTimeMillis(claimTime);
    if (event.status === 'PENDING') {
      return !event.nextAttemptAt ||
        getIsoTimeMillis(event.nextAttemptAt) <= nowTime;
    }
    if (event.status === 'RETRY_WAIT') {
      return Boolean(
        event.nextAttemptAt &&
          getIsoTimeMillis(event.nextAttemptAt) <= nowTime
      );
    }
    return false;
  }

  function claimBatchInternal_(eventType, limit, workerId, now) {
    var claimLimit = Math.max(1, Number(limit || getConfigInt_('QUEUE_BATCH_SIZE', DEFAULTS.batchSize)));
    var normalizedWorkerId = String(workerId || '').trim();
    ensure(normalizedWorkerId !== '', 'VALIDATION_REQUEST_INVALID', 'workerId is required.');
    var claimTime = normalizeNow_(now);
    return LockManager.withScriptLock('queue-claim-batch', function() {
      var events = eventType == null
        ? SheetRepository.listClaimableEvents(
          claimLimit,
          parseIsoToDate(claimTime)
        )
        : SheetRepository.listClaimableEventsByType(
          eventType,
          claimLimit,
          parseIsoToDate(claimTime)
        );
      return events.map(function(event) {
        var leaseToken = createLeaseToken_();
        SheetRepository.updateEvent(event.eventId, {
          status: 'PROCESSING',
          lockedAt: claimTime,
          // `lockedBy` is an opaque, claim-scoped fencing token. It is
          // intentionally different for every event, including events claimed
          // by the same worker execution.
          lockedBy: leaseToken,
          updatedAt: claimTime
        });
        return SheetRepository.getEventById(event.eventId);
      });
    });
  }

  function markDone(eventId, result) {
    // Keep the established public signature. The queue worker supplies the
    // claim lease as an internal third argument. Historical PROCESSING rows
    // whose lockedBy value predates managed leases remain transitionable.
    var expectedLeaseToken = arguments.length > 2 ? arguments[2] : null;
    return LockManager.withScriptLock('queue-mark-done', function() {
      var event = requireProcessingEvent_(eventId, expectedLeaseToken);
      var completedAt = deriveResultTimestamp_(result) || toIsoStringInTokyo(new Date());
      var patch = {
        status: 'DONE',
        completedAt: completedAt,
        updatedAt: completedAt,
        lockedAt: null,
        lockedBy: null,
        nextAttemptAt: null,
        lastError: null
      };
      var routedImageTempFileId = null;
      if (
        event.eventType === 'CHAT_REPLY' &&
        result &&
        result.status === 'routed'
      ) {
        ensure(
          result.route === 'PRODUCT_INFO' || result.route === 'ADMIN_OOC',
          'STORAGE_DATA_CORRUPTED',
          'A non-character route result is invalid.'
        );
        ensure(
          event.payload &&
            event.payload.characterRuntimeMode === 'enforced' &&
            Validators.isUuidV4(event.payload.userMessageId),
          'STORAGE_DATA_CORRUPTED',
          'A non-character route requires an enforced chat event.'
        );
        normalizeCharacterBinding_(event.payload.characterBinding);
        patch.payload_json = mergePayload_(event.payload, {
          completionRoute: result.route
        });
        if (event.payload.image && event.payload.image.tempFileId) {
          routedImageTempFileId = event.payload.image.tempFileId;
        }
      }
      SheetRepository.updateEvent(eventId, patch);
      var completedEvent = SheetRepository.getEventById(eventId);
      if (routedImageTempFileId) {
        try {
          DriveTempRepository.trashTempImage(routedImageTempFileId);
        } catch (ignoredCleanup) {}
      }
      return completedEvent;
    });
  }

  function markRetry(eventId, error, nextAttemptAt) {
    // Internal fourth argument; see markDone.
    var expectedLeaseToken = arguments.length > 3 ? arguments[3] : null;
    return LockManager.withScriptLock('queue-mark-retry', function() {
      var event = requireProcessingEvent_(eventId, expectedLeaseToken);
      var normalizedError = normalizeError(error);
      var persistedError = toPersistedError(normalizedError);
      var nextAttemptCount = Number(event.attemptCount || 0) + 1;
      if (nextAttemptCount >= DEFAULTS.maxAttempts &&
          !RetryPolicy.isWeatherRetry(event.eventType, normalizedError.code)) {
        return markDeadWithoutLock_(eventId, normalizedError, nextAttemptCount);
      }
      var retryAtIso = normalizeNextAttemptAt_(nextAttemptAt);
      SheetRepository.updateEvent(eventId, {
        status: 'RETRY_WAIT',
        attemptCount: nextAttemptCount,
        nextAttemptAt: retryAtIso,
        lockedAt: null,
        lockedBy: null,
        updatedAt: toIsoStringInTokyo(new Date()),
        completedAt: null,
        lastError: {
          code: persistedError.code,
          message: persistedError.message
        }
      });
      return SheetRepository.getEventById(eventId);
    });
  }

  function markDead(eventId, error) {
    // Internal third argument; see markDone.
    var expectedLeaseToken = arguments.length > 2 ? arguments[2] : null;
    return LockManager.withScriptLock('queue-mark-dead', function() {
      var event = requireProcessingEvent_(eventId, expectedLeaseToken);
      return markDeadWithoutLock_(eventId, normalizeError(error), Number(event.attemptCount || 0));
    });
  }

  function recoverStale(now) {
    var nowIso = normalizeNow_(now);
    var staleMinutes = getConfigInt_('QUEUE_STALE_MINUTES', DEFAULTS.staleMinutes);
    return LockManager.withScriptLock('queue-recover-stale', function() {
      var staleEvents = SheetRepository.listStaleProcessingEvents(parseIsoToDate(nowIso), staleMinutes);
      staleEvents.forEach(function(event) {
        SheetRepository.updateEvent(event.eventId, {
          status: 'RETRY_WAIT',
          nextAttemptAt: nowIso,
          lockedAt: null,
          lockedBy: null,
          updatedAt: nowIso
        });
      });
      return staleEvents.map(function(event) {
        return SheetRepository.getEventById(event.eventId);
      });
    });
  }

  function expediteDiaryNarrativeLengthRetries(now) {
    var nowIso = normalizeNow_(now);
    return LockManager.withScriptLock('queue-expedite-diary-length-retry', function() {
      var events = SheetRepository.listEventsByType('DIARY_GENERATE');
      var eligible = events.filter(function(event) {
        var lastError = event.lastError || {};
        return event.status === 'RETRY_WAIT' &&
          String(event.dedupeKey || '').indexOf('DIARY_GENERATE_REPAIR:') === 0 &&
          lastError.code === 'GEMINI_BAD_RESPONSE' &&
          /below the configured minimum/i.test(String(lastError.message || ''));
      });
      eligible.forEach(function(event) {
        SheetRepository.updateEvent(event.eventId, {
          nextAttemptAt: nowIso,
          updatedAt: nowIso
        });
      });
      return {
        assessed: events.length,
        expedited: eligible.length
      };
    });
  }

  function requeueDeadAsNewEvent(eventId, manualRequestId, now) {
    return LockManager.withScriptLock('queue-requeue-dead', function() {
      var event = SheetRepository.getEventById(eventId);
      ensure(event, 'CONFIG_MISSING', 'Event was not found.');
      ensure(event.status === 'DEAD', 'VALIDATION_REQUEST_INVALID', 'Only DEAD events can be requeued.');
      ensure(event.eventType === 'CHAT_REPLY', 'VALIDATION_REQUEST_INVALID', 'Manual requeue is only supported for CHAT_REPLY.');
      Validators.assertUuidV4(manualRequestId, 'manualRequestId');
      var requestId = event.payload && event.payload.requestId;
      ensure(Validators.isUuidV4(requestId), 'VALIDATION_REQUEST_INVALID', 'Original requestId is missing.');
      var nowIso = normalizeNow_(now);
      var manualDedupeKey = 'CHAT_REPLY_MANUAL:' + requestId + ':' + manualRequestId;
      var existingManualRetry = SheetRepository.getEventByDedupeKey(manualDedupeKey);
      if (existingManualRetry) {
        return existingManualRetry;
      }
      var nextEvent = normalizeEventForInsert_({
        eventType: 'CHAT_REPLY',
        dedupeKey: manualDedupeKey,
        payload: mergePayload_(event.payload, {
          requestId: requestId,
          manualRequestId: manualRequestId,
          originalEventId: event.eventId,
          requestedAt: nowIso
        }),
        status: 'PENDING',
        attemptCount: 0,
        nextAttemptAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      SheetRepository.insertEvent(nextEvent);
      return nextEvent;
    });
  }

  function requeueDeadDiaryAsNewEvent(eventId, manualRequestId, now) {
    return LockManager.withScriptLock('queue-requeue-dead-diary', function() {
      var event = SheetRepository.getEventById(eventId);
      ensure(event, 'CONFIG_MISSING', 'Event was not found.');
      ensure(event.status === 'DEAD', 'VALIDATION_REQUEST_INVALID', 'Only DEAD events can be repaired.');
      ensure(event.eventType === 'DIARY_GENERATE', 'VALIDATION_REQUEST_INVALID', 'Diary repair requires a DIARY_GENERATE event.');
      Validators.assertUuidV4(manualRequestId, 'manualRequestId');
      var diaryDate = event.payload && event.payload.diaryDate;
      Validators.assertDateString(diaryDate, 'event.payload.diaryDate');

      var manualDedupeKey = 'DIARY_GENERATE_REPAIR:' + diaryDate + ':' + manualRequestId;
      var existingManualRepair = SheetRepository.getEventByDedupeKey(manualDedupeKey);
      if (existingManualRepair) {
        return existingManualRepair;
      }

      var activeDiaryEvent = findActiveDiaryEventByDateWithoutLock_(diaryDate);
      if (activeDiaryEvent) {
        return activeDiaryEvent;
      }

      var nowIso = normalizeNow_(now);
      var nextEvent = normalizeEventForInsert_({
        eventType: 'DIARY_GENERATE',
        dedupeKey: manualDedupeKey,
        payload: mergePayload_(event.payload, {
          diaryDate: diaryDate,
          requestedAt: nowIso,
          manualRequestId: manualRequestId,
          originalEventId: event.eventId
        }),
        status: 'PENDING',
        attemptCount: 0,
        nextAttemptAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      SheetRepository.insertEvent(nextEvent);
      return nextEvent;
    });
  }

  function requeueDeadMemoryAsNewEvent(
    eventId,
    manualRequestId,
    now,
    expectedFingerprint
  ) {
    return LockManager.withScriptLock(
      'queue-requeue-dead-memory',
      function() {
        var event = SheetRepository.getEventById(eventId);
        ensure(
          event,
          'CONFIG_MISSING',
          'Event was not found.'
        );
        ensure(
          event.status === 'DEAD' &&
            event.eventType === 'MEMORY_EXTRACT',
          'VALIDATION_REQUEST_INVALID',
          'Memory recovery requires a DEAD MEMORY_EXTRACT event.'
        );
        Validators.assertUuidV4(
          manualRequestId,
          'manualRequestId'
        );
        ensure(
          expectedFingerprint &&
            matchesExpectedDeadMemoryFingerprint_(
              event,
              expectedFingerprint
            ),
          'VALIDATION_REQUEST_INVALID',
          'The DEAD memory event changed before recovery.'
        );
        ensure(
          !hasActiveEvents_(),
          'VALIDATION_REQUEST_INVALID',
          'Memory recovery requires an otherwise idle queue.'
        );
        ensure(
          matchesExpectedMemoryCursor_(
            expectedFingerprint.lastMemoryCursor
          ),
          'VALIDATION_REQUEST_INVALID',
          'The memory cursor changed before recovery.'
        );

        var repairDedupeKey =
          'MEMORY_EXTRACT_REPAIR:' + event.eventId;
        var existingRepair =
          SheetRepository.getEventByDedupeKey(
            repairDedupeKey
          );
        if (existingRepair) {
          return existingRepair;
        }

        var nowIso = normalizeNow_(now);
        var nextEvent = normalizeEventForInsert_({
          eventType: 'MEMORY_EXTRACT',
          dedupeKey: repairDedupeKey,
          payload: mergePayload_(event.payload, {
            manualRequestId: manualRequestId,
            originalEventId: event.eventId
          }),
          status: 'PENDING',
          attemptCount: 0,
          nextAttemptAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso
        });
        SheetRepository.insertEvent(nextEvent);
        return nextEvent;
      }
    );
  }

  function matchesExpectedDeadMemoryFingerprint_(
    event,
    fingerprint
  ) {
    return Boolean(
      matchesExpectedClaimFingerprint_(
        event,
        fingerprint
      ) &&
        event.status === 'DEAD' &&
        Number.isSafeInteger(
          Number(event.attemptCount)
        ) &&
        Number(event.attemptCount) > 0 &&
        Number(event.attemptCount) <= 5 &&
        event.nextAttemptAt == null &&
        event.lockedAt == null &&
        event.lockedBy == null &&
        (event.completedAt || null) ===
          (fingerprint.completedAt || null) &&
        (event.updatedAt || null) ===
          (fingerprint.updatedAt || null) &&
        event.lastError &&
        event.lastError.code ===
          fingerprint.lastErrorCode
    );
  }

  function hasActiveEvents_() {
    var activeStatuses = {
      PENDING: true,
      PROCESSING: true,
      RETRY_WAIT: true
    };
    return (SheetRepository.listEvents() || []).some(
      function(event) {
        return event && activeStatuses[event.status];
      }
    );
  }

  function assessDeadEventRecovery(eventId) {
    var event = SheetRepository.getEventById(eventId);
    ensure(event, 'CONFIG_MISSING', 'Event was not found.');
    if (event.status !== 'DEAD') {
      return {
        eventType: event.eventType,
        status: event.status,
        action: 'NO_ACTION',
        reason: 'EVENT_IS_NOT_DEAD'
      };
    }

    var assessments = {
      CHAT_REPLY: {
        action: 'REQUEUE_AS_NEW_EVENT',
        reason: 'USE_UNIQUE_MANUAL_REQUEST_ID'
      },
      MEMORY_EXTRACT: {
        action: 'MANUAL_REVIEW_REQUIRED',
        reason: 'VERIFY_SOURCE_RANGE_BEFORE_RETRY'
      },
      DIARY_GENERATE: {
        action: 'MANUAL_REVIEW_REQUIRED',
        reason: 'USE_DIARY_REPAIR_WORKFLOW'
      },
      PROACTIVE_SEND: {
        action: 'DO_NOT_REPLAY',
        reason: 'WAIT_FOR_FRESH_ELIGIBILITY_EVALUATION'
      },
      MORNING_WEATHER_SEND: {
        action: 'DO_NOT_REPLAY',
        reason: 'WAIT_FOR_NEXT_MORNING'
      },
      WEEKLY_BACKUP: {
        action: 'MANUAL_REVIEW_REQUIRED',
        reason: 'VERIFY_EXISTING_BACKUP_BEFORE_RETRY'
      }
    };
    var assessment = assessments[event.eventType] || {
      action: 'MANUAL_REVIEW_REQUIRED',
      reason: 'UNRECOGNIZED_EVENT_TYPE'
    };
    return {
      eventType: event.eventType,
      status: event.status,
      action: assessment.action,
      reason: assessment.reason
    };
  }

  function normalizeEventForInsert_(event) {
    ensure(event && typeof event === 'object', 'VALIDATION_REQUEST_INVALID', 'event is required.');
    var eventType = String(event.eventType || '').trim();
    Validators.assertEnum(eventType, APP_CONSTANTS.EVENT_TYPES, 'event.eventType');
    var nowIso = normalizeNow_(event.createdAt || event.updatedAt);
    var payload = normalizePayload_(eventType, event.payload);
    var generatedDedupeKey = buildDedupeKey_(eventType, payload);
    var dedupeKey = String(
      event.dedupeKey || generatedDedupeKey
    ).trim();
    ensure(
      dedupeKey !== '',
      'VALIDATION_REQUEST_INVALID',
      'dedupeKey is required.'
    );
    if (eventType === 'PROACTIVE_SEND' || eventType === 'MORNING_WEATHER_SEND') {
      ensure(
        dedupeKey === generatedDedupeKey,
        'VALIDATION_REQUEST_INVALID',
        eventType + ' dedupeKey must match its decision payload.'
      );
    }
    return {
      eventId: event.eventId && Validators.isUuidV4(event.eventId) ? event.eventId : generateUuidV4(),
      eventType: eventType,
      dedupeKey: dedupeKey,
      payload: payload,
      status: event.status || 'PENDING',
      attemptCount: Number(event.attemptCount || 0),
      nextAttemptAt: event.nextAttemptAt || null,
      lockedAt: event.lockedAt || null,
      lockedBy: event.lockedBy || null,
      createdAt: event.createdAt || nowIso,
      updatedAt: event.updatedAt || nowIso,
      completedAt: event.completedAt || null,
      lastError: event.lastError || null
    };
  }

  function normalizePayload_(eventType, payload) {
    ensure(payload && typeof payload === 'object' && !Array.isArray(payload), 'VALIDATION_REQUEST_INVALID', 'payload must be an object.');
    if (eventType === 'CHAT_REPLY') {
      ensure(Validators.isUuidV4(payload.requestId), 'VALIDATION_REQUEST_INVALID', 'CHAT_REPLY payload.requestId must be a UUID v4.');
      ensure(Validators.isUuidV4(payload.userMessageId), 'VALIDATION_REQUEST_INVALID', 'CHAT_REPLY payload.userMessageId must be a UUID v4.');
      ensure(
        Validators.isIsoDateTimeString(
          payload.requestedAt || toIsoStringInTokyo(new Date())
        ),
        'VALIDATION_REQUEST_INVALID',
        'CHAT_REPLY payload.requestedAt must be an ISO 8601 string.'
      );
      var hasManualRequestId = payload.manualRequestId != null;
      var hasOriginalEventId = payload.originalEventId != null;
      ensure(
        hasManualRequestId === hasOriginalEventId,
        'VALIDATION_REQUEST_INVALID',
        'CHAT_REPLY manual retry ids must be provided together.'
      );
      if (hasManualRequestId) {
        ensure(
          Validators.isUuidV4(payload.manualRequestId),
          'VALIDATION_REQUEST_INVALID',
          'CHAT_REPLY payload.manualRequestId must be a UUID v4.'
        );
        ensure(
          Validators.isUuidV4(payload.originalEventId),
          'VALIDATION_REQUEST_INVALID',
          'CHAT_REPLY payload.originalEventId must be a UUID v4.'
        );
      }
      var chatPayload = {
        requestId: payload.requestId,
        userMessageId: payload.userMessageId,
        requestedAt: payload.requestedAt || toIsoStringInTokyo(new Date()),
        image: payload.image || null,
        manualRequestId: hasManualRequestId ? payload.manualRequestId : null,
        originalEventId: hasOriginalEventId ? payload.originalEventId : null
      };
      var runtimeMode = payload.characterRuntimeMode == null
        ? null
        : String(payload.characterRuntimeMode);
      ensure(
        runtimeMode == null || runtimeMode === 'legacy' || runtimeMode === 'enforced',
        'VALIDATION_REQUEST_INVALID',
        'CHAT_REPLY payload.characterRuntimeMode is invalid.'
      );
      if (runtimeMode != null) {
        chatPayload.characterRuntimeMode = runtimeMode;
      }
      if (runtimeMode === 'enforced') {
        chatPayload.characterBinding = normalizeCharacterBinding_(
          payload.characterBinding
        );
      } else {
        ensure(
          payload.characterBinding == null,
          'VALIDATION_REQUEST_INVALID',
          'Legacy CHAT_REPLY payload must not contain a character binding.'
        );
      }
      if (payload.completionRoute != null) {
        ensure(
          runtimeMode === 'enforced' &&
            (
              payload.completionRoute === 'PRODUCT_INFO' ||
              payload.completionRoute === 'ADMIN_OOC'
            ),
          'VALIDATION_REQUEST_INVALID',
          'CHAT_REPLY payload.completionRoute requires enforced mode.'
        );
        chatPayload.completionRoute = payload.completionRoute;
      }
      return chatPayload;
    }
    if (eventType === 'MEMORY_EXTRACT') {
      var hasMemoryManualRequestId =
        payload.manualRequestId != null;
      var hasMemoryOriginalEventId =
        payload.originalEventId != null;
      ensure(
        hasMemoryManualRequestId ===
          hasMemoryOriginalEventId,
        'VALIDATION_REQUEST_INVALID',
        'MEMORY_EXTRACT repair ids must be provided together.'
      );
      if (hasMemoryManualRequestId) {
        Validators.assertUuidV4(
          payload.manualRequestId,
          'MEMORY_EXTRACT payload.manualRequestId'
        );
        Validators.assertUuidV4(
          payload.originalEventId,
          'MEMORY_EXTRACT payload.originalEventId'
        );
      }
      var memoryPayload = {
        firstMessageId: payload.firstMessageId,
        lastMessageId: payload.lastMessageId,
        sourceMessageIds: payload.sourceMessageIds,
        requestedAt: payload.requestedAt
      };
      var memoryRuntimeMode = payload.characterRuntimeMode == null
        ? null
        : String(payload.characterRuntimeMode);
      ensure(
        memoryRuntimeMode == null ||
          memoryRuntimeMode === 'legacy' ||
          memoryRuntimeMode === 'enforced',
        'VALIDATION_REQUEST_INVALID',
        'MEMORY_EXTRACT payload.characterRuntimeMode is invalid.'
      );
      if (memoryRuntimeMode != null) {
        memoryPayload.characterRuntimeMode = memoryRuntimeMode;
      }
      if (memoryRuntimeMode === 'enforced') {
        memoryPayload.characterBinding = normalizeCharacterBinding_(
          payload.characterBinding
        );
      } else {
        ensure(
          payload.characterBinding == null,
          'VALIDATION_REQUEST_INVALID',
          'Legacy MEMORY_EXTRACT payload must not contain a character binding.'
        );
      }
      if (hasMemoryManualRequestId) {
        memoryPayload.manualRequestId =
          payload.manualRequestId;
        memoryPayload.originalEventId =
          payload.originalEventId;
      }
      return memoryPayload;
    }
    if (eventType === 'DIARY_GENERATE') {
      ensure(
        Validators.isDateString(payload.diaryDate),
        'VALIDATION_REQUEST_INVALID',
        'DIARY_GENERATE payload.diaryDate must be a yyyy-MM-dd string.'
      );
      ensure(
        Validators.isIsoDateTimeString(payload.requestedAt),
        'VALIDATION_REQUEST_INVALID',
        'DIARY_GENERATE payload.requestedAt must be an ISO 8601 string.'
      );
      var diaryPayload = {
        diaryDate: payload.diaryDate,
        requestedAt: payload.requestedAt
      };
      var diaryRuntimeMode = payload.characterRuntimeMode == null
        ? null
        : String(payload.characterRuntimeMode);
      ensure(
        diaryRuntimeMode == null ||
          diaryRuntimeMode === 'legacy' ||
          diaryRuntimeMode === 'enforced',
        'VALIDATION_REQUEST_INVALID',
        'DIARY_GENERATE payload.characterRuntimeMode is invalid.'
      );
      if (diaryRuntimeMode != null) {
        diaryPayload.characterRuntimeMode = diaryRuntimeMode;
      }
      if (diaryRuntimeMode === 'enforced') {
        diaryPayload.characterBinding = normalizeCharacterBinding_(
          payload.characterBinding
        );
      } else {
        ensure(
          payload.characterBinding == null,
          'VALIDATION_REQUEST_INVALID',
          'Legacy DIARY_GENERATE payload must not contain a character binding.'
        );
      }
      if (payload.manualRequestId != null || payload.originalEventId != null) {
        Validators.assertUuidV4(payload.manualRequestId, 'DIARY_GENERATE payload.manualRequestId');
        Validators.assertUuidV4(payload.originalEventId, 'DIARY_GENERATE payload.originalEventId');
        diaryPayload.manualRequestId = payload.manualRequestId;
        diaryPayload.originalEventId = payload.originalEventId;
      }
      return diaryPayload;
    }
    if (eventType === 'MORNING_WEATHER_SEND') {
      ensure(
        Validators.isDateString(payload.targetDate) &&
          Validators.isIsoDateTimeString(payload.requestedAt) &&
          Object.keys(payload).length === 2,
        'VALIDATION_REQUEST_INVALID',
        'Morning weather requires only targetDate and requestedAt.'
      );
      return { targetDate: payload.targetDate, requestedAt: payload.requestedAt };
    }
    if (eventType === 'PROACTIVE_SEND') {
      var hasOwn = Object.prototype.hasOwnProperty;
      var proactiveRuntimeMode = payload.characterRuntimeMode == null
        ? null
        : String(payload.characterRuntimeMode);

      ensure(
        Validators.isDateString(payload.targetDate),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.targetDate must be a yyyy-MM-dd string.'
      );
      ensure(
        hasOwn.call(payload, 'sequence'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.sequence is required.'
      );
      ensure(
        hasOwn.call(payload, 'requestedAt') &&
          Validators.isIsoDateTimeString(payload.requestedAt),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.requestedAt must be an ISO 8601 string.'
      );
      ensure(
        hasOwn.call(payload, 'decisionSlot') &&
          /^[0-9]+$/.test(String(payload.decisionSlot)),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.decisionSlot must contain digits only.'
      );
      ensure(
        hasOwn.call(payload, 'messageDedupeKey'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.messageDedupeKey is required.'
      );
      ensure(
        hasOwn.call(payload, 'probability'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.probability is required.'
      );
      ensure(
        hasOwn.call(payload, 'sample'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.sample is required.'
      );
      ensure(
        hasOwn.call(payload, 'elapsedMinutes'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.elapsedMinutes is required.'
      );
      ensure(
        hasOwn.call(payload, 'timeWeight'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.timeWeight is required.'
      );
      ensure(
        hasOwn.call(payload, 'policyBinding'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.policyBinding is required.'
      );
      ensure(
        proactiveRuntimeMode === 'legacy' ||
          proactiveRuntimeMode === 'enforced',
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.characterRuntimeMode is required.'
      );
      ensure(
        !hasOwn.call(payload, 'subject') &&
          !hasOwn.call(payload, 'body') &&
          !hasOwn.call(payload, 'message'),
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload must not contain generated content.'
      );

      var sequence = Number(payload.sequence);
      var decisionSlot = String(payload.decisionSlot);
      var probability = Number(payload.probability);
      var sample = Number(payload.sample);
      var elapsedMinutes = Number(payload.elapsedMinutes);
      var timeWeight = Number(payload.timeWeight);
      var proactiveReason = payload.reason == null
        ? null
        : String(payload.reason);
      var proactivePolicyBinding =
        normalizeProactivePolicyBinding_(payload.policyBinding);
      var expectedMessageDedupeKey =
        'PROACTIVE_MESSAGE:' +
        payload.targetDate +
        ':' +
        sequence;

      ensure(
        isFinite(sequence) &&
          sequence >= 1 &&
          Math.floor(sequence) === sequence,
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.sequence must be a positive integer.'
      );
      ensure(
        String(payload.messageDedupeKey) ===
          expectedMessageDedupeKey,
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.messageDedupeKey is invalid.'
      );
      ensure(
        isFinite(probability) &&
          probability >= 0 &&
          probability <= 1,
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.probability must be between 0 and 1.'
      );
      ensure(
        isFinite(sample) && sample >= 0 && sample < 1,
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.sample must be in the range [0, 1).'
      );
      ensure(
        isFinite(elapsedMinutes) && elapsedMinutes >= 0,
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.elapsedMinutes must be non-negative.'
      );
      ensure(
        isFinite(timeWeight) && timeWeight >= 0,
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.timeWeight must be non-negative.'
      );
      ensure(
        proactiveReason == null ||
          proactiveReason === 'deterministic_probability_hit' ||
          proactiveReason === 'local_silence_threshold',
        'VALIDATION_REQUEST_INVALID',
        'PROACTIVE_SEND payload.reason is invalid.'
      );

      var proactivePayload = {
        targetDate: payload.targetDate,
        sequence: sequence,
        requestedAt: payload.requestedAt,
        decisionSlot: decisionSlot,
        messageDedupeKey: expectedMessageDedupeKey,
        probability: probability,
        sample: sample,
        elapsedMinutes: elapsedMinutes,
        timeWeight: timeWeight,
        reason: proactiveReason,
        characterRuntimeMode: proactiveRuntimeMode,
        policyBinding: proactivePolicyBinding
      };
      if (proactiveRuntimeMode === 'enforced') {
        proactivePayload.characterBinding = normalizeCharacterBinding_(
          payload.characterBinding
        );
      } else {
        ensure(
          payload.characterBinding == null,
          'VALIDATION_REQUEST_INVALID',
          'Legacy PROACTIVE_SEND payload must not contain a character binding.'
        );
      }
      return proactivePayload;
    }
    if (eventType === 'WEEKLY_BACKUP') {
      ensure(Validators.isDateString(payload.backupDate), 'VALIDATION_REQUEST_INVALID', 'WEEKLY_BACKUP payload.backupDate must be a yyyy-MM-dd string.');
      return {
        backupDate: payload.backupDate,
        requestedAt: payload.requestedAt || toIsoStringInTokyo(new Date())
      };
    }
    return payload;
  }

  function normalizeCharacterBinding_(value) {
    var fields = [
      'profileSchemaVersion',
      'profileRevision',
      'policyVersion',
      'catalogVersion',
      'characterPackId',
      'characterPackVersion'
    ];
    ensure(
      value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === fields.length &&
        fields.every(function(field) {
          return Object.prototype.hasOwnProperty.call(value, field);
        }) &&
        value.profileSchemaVersion === APP_CONSTANTS.CHARACTER.PROFILE_SCHEMA_VERSION &&
        typeof value.profileRevision === 'number' &&
        Number.isSafeInteger(value.profileRevision) &&
        value.profileRevision > 0 &&
        value.policyVersion === APP_CONSTANTS.CHARACTER.POLICY_VERSION &&
        value.catalogVersion === APP_CONSTANTS.CHARACTER.CATALOG_VERSION &&
        typeof value.characterPackId === 'string' &&
        /^[a-z0-9][a-z0-9-]{2,63}$/.test(value.characterPackId) &&
        typeof value.characterPackVersion === 'string' &&
        /^[a-z0-9][a-z0-9.-]{2,79}$/.test(value.characterPackVersion),
      'VALIDATION_REQUEST_INVALID',
      'Queue payload.characterBinding is invalid.'
    );
    return {
      profileSchemaVersion: value.profileSchemaVersion,
      profileRevision: value.profileRevision,
      policyVersion: value.policyVersion,
      catalogVersion: value.catalogVersion,
      characterPackId: value.characterPackId,
      characterPackVersion: value.characterPackVersion
    };
  }

  function normalizeProactivePolicyBinding_(value) {
    ensure(
      value &&
        typeof value === 'object' &&
        !Array.isArray(value),
      'VALIDATION_REQUEST_INVALID',
      'PROACTIVE_SEND payload.policyBinding is invalid.'
    );
    var keys = Object.keys(value).sort();
    ensure(
      JSON.stringify(keys) ===
        JSON.stringify(['environment', 'frequency', 'mode']),
      'VALIDATION_REQUEST_INVALID',
      'PROACTIVE_SEND payload.policyBinding fields are invalid.'
    );
    var environment = String(value.environment || '');
    var frequency = String(value.frequency || '');
    var mode = String(value.mode || '');
    ensure(
      APP_CONSTANTS.APP_ENVS.indexOf(environment) !== -1 &&
        APP_CONSTANTS.CHARACTER.PROACTIVE_FREQUENCIES.indexOf(
          frequency
        ) !== -1 &&
        frequency !== 'off' &&
        (mode === 'probability' || mode === 'threshold'),
      'VALIDATION_REQUEST_INVALID',
      'PROACTIVE_SEND payload.policyBinding values are invalid.'
    );
    return {
      environment: environment,
      frequency: frequency,
      mode: mode
    };
  }

  function buildDedupeKey_(eventType, payload) {
    if (eventType === 'CHAT_REPLY') {
      if (payload.manualRequestId) {
        return 'CHAT_REPLY_MANUAL:' + payload.requestId + ':' + payload.manualRequestId;
      }
      return 'CHAT_REPLY:' + payload.requestId;
    }
    if (eventType === 'MEMORY_EXTRACT') {
      return 'MEMORY_EXTRACT:' + payload.firstMessageId + ':' + payload.lastMessageId;
    }
    if (eventType === 'DIARY_GENERATE') {
      return 'DIARY_GENERATE:' + payload.diaryDate;
    }
    if (eventType === 'PROACTIVE_SEND') {
      return 'PROACTIVE_SEND:' +
        payload.targetDate + ':' +
        Number(payload.sequence) + ':' +
        String(payload.decisionSlot);
    }
    if (eventType === 'MORNING_WEATHER_SEND') {
      return 'morning-weather:' + payload.targetDate;
    }
    if (eventType === 'WEEKLY_BACKUP') {
      return 'WEEKLY_BACKUP:' + payload.backupDate;
    }
    throw createAppError('VALIDATION_REQUEST_INVALID', 'Unsupported eventType for dedupe generation.');
  }

  function requireProcessingEvent_(eventId, expectedLeaseToken) {
    var event = SheetRepository.getEventById(eventId);
    ensure(event, 'CONFIG_MISSING', 'Event was not found.');
    assertClaimLease_(event, expectedLeaseToken);
    ensure(event.status === 'PROCESSING', 'VALIDATION_REQUEST_INVALID', 'Event must be PROCESSING for this transition.');
    return event;
  }

  function assertClaimLease_(event, expectedLeaseToken) {
    var currentLeaseToken = event && event.lockedBy != null
      ? String(event.lockedBy)
      : null;
    var expected = expectedLeaseToken != null
      ? String(expectedLeaseToken)
      : null;
    var currentIsManaged = isManagedLeaseToken_(currentLeaseToken);
    var expectedIsManaged = isManagedLeaseToken_(expected);

    // New claims are fenced: a transition without the exact claim token is a
    // stale-worker conflict. Check before status so a worker whose event was
    // recovered to RETRY_WAIT also exits as lease-lost instead of attempting a
    // second lifecycle transition.
    if (
      currentIsManaged ||
      expectedIsManaged
    ) {
      if (
        currentIsManaged &&
        expectedIsManaged &&
        currentLeaseToken === expected
      ) {
        return true;
      }
      throw leaseLostError_();
    }

    // Compatibility for PROCESSING rows claimed before managed lease tokens
    // were introduced. If a legacy caller supplies its old owner value, it
    // must still match.
    if (
      expected != null &&
      currentLeaseToken !== expected
    ) {
      throw leaseLostError_();
    }
    return true;
  }

  function createLeaseToken_() {
    return LEASE_TOKEN_PREFIX + generateUuidV4();
  }

  function isManagedLeaseToken_(value) {
    if (typeof value !== 'string' || value.indexOf(LEASE_TOKEN_PREFIX) !== 0) {
      return false;
    }
    return Validators.isUuidV4(value.slice(LEASE_TOKEN_PREFIX.length));
  }

  function leaseLostError_() {
    return createAppError(
      'QUEUE_LOCK_BUSY',
      'Queue event lease no longer belongs to this worker.',
      { reason: 'QUEUE_LEASE_MISMATCH' }
    );
  }

  function findActiveDiaryEventByDateWithoutLock_(diaryDate) {
    Validators.assertDateString(diaryDate, 'diaryDate');
    if (typeof SheetRepository.listEventsByType !== 'function') {
      return SheetRepository.getActiveEventByDedupeKey('DIARY_GENERATE:' + diaryDate);
    }
    var activeStatuses = {
      PENDING: true,
      PROCESSING: true,
      RETRY_WAIT: true
    };
    var events = SheetRepository.listEventsByType('DIARY_GENERATE')
      .filter(function(event) {
        return activeStatuses[event.status] &&
          event.payload &&
          event.payload.diaryDate === diaryDate;
      })
      .sort(function(left, right) {
        return safeEventTime_(right.updatedAt || right.createdAt) -
          safeEventTime_(left.updatedAt || left.createdAt);
      });
    return events.length > 0 ? events[0] : null;
  }

  function safeEventTime_(value) {
    var time = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return isFinite(time) ? time : 0;
  }

  function markDeadWithoutLock_(eventId, error, attemptCount) {
    var nowIso = toIsoStringInTokyo(new Date());
    var persistedError = toPersistedError(error);
    SheetRepository.updateEvent(eventId, {
      status: 'DEAD',
      attemptCount: attemptCount == null ? undefined : attemptCount,
      nextAttemptAt: null,
      lockedAt: null,
      lockedBy: null,
      updatedAt: nowIso,
      completedAt: nowIso,
      lastError: {
        code: persistedError.code,
        message: persistedError.message
      }
    });
    return SheetRepository.getEventById(eventId);
  }

  function normalizeNow_(value) {
    if (value && Validators.isIsoDateTimeString(value)) {
      return value;
    }
    if (value instanceof Date) {
      return toIsoStringInTokyo(value);
    }
    return toIsoStringInTokyo(new Date());
  }

  function normalizeNextAttemptAt_(value) {
    if (value instanceof Date) {
      return toIsoStringInTokyo(value);
    }
    ensure(Validators.isIsoDateTimeString(value), 'VALIDATION_REQUEST_INVALID', 'nextAttemptAt must be an ISO 8601 string.');
    return value;
  }

  function deriveResultTimestamp_(result) {
    if (!result || typeof result !== 'object') {
      return null;
    }
    if (result.assistantMessage && result.assistantMessage.createdAt) {
      return result.assistantMessage.createdAt;
    }
    if (result.createdAt) {
      return result.createdAt;
    }
    return null;
  }

  function mergePayload_(left, right) {
    var merged = {};
    Object.keys(left || {}).forEach(function(key) {
      merged[key] = left[key];
    });
    Object.keys(right || {}).forEach(function(key) {
      merged[key] = right[key];
    });
    return merged;
  }

  function getConfigInt_(key, fallback) {
    try {
      var config = ConfigRepository.getByKey(key);
      return config && config.value != null ? Number(config.value) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  return {
    enqueue: enqueue,
    claimBatch: claimBatch,
    claimBatchByType: claimBatchByType,
    claimEventById: claimEventById,
    markDone: markDone,
    markRetry: markRetry,
    markDead: markDead,
    recoverStale: recoverStale,
    expediteDiaryNarrativeLengthRetries: expediteDiaryNarrativeLengthRetries,
    requeueDeadAsNewEvent: requeueDeadAsNewEvent,
    requeueDeadDiaryAsNewEvent: requeueDeadDiaryAsNewEvent,
    requeueDeadMemoryAsNewEvent:
      requeueDeadMemoryAsNewEvent,
    assessDeadEventRecovery: assessDeadEventRecovery,
    __test: {
      buildDedupeKey: buildDedupeKey_,
      normalizePayload: normalizePayload_,
      findActiveDiaryEventByDate: findActiveDiaryEventByDateWithoutLock_,
      isManagedLeaseToken: isManagedLeaseToken_
    }
  };
})();
