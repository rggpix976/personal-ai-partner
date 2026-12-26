function processQueueJob() {
  var workerId = 'processQueueJob:' + generateUuidV4();
  var now = new Date();
  var correlationId = generateUuidV4();
  var recovered = null;
  var claimed = null;
  try {
    recovered = QueueService.recoverStale(now) || [];
    claimed = QueueService.claimBatch(getQueueBatchSize_(), workerId, now) || [];
  } catch (error) {
    var normalized = normalizeError(error);
    if (normalized.code !== 'QUEUE_LOCK_BUSY') {
      throw normalized;
    }
    AppLogger.writeDebugLog('WARN', 'processQueueJob', 'Queue worker skipped because another worker owns the script lock.', {
      code: normalized.code
    }, correlationId);
    return {
      workerId: workerId,
      recoveredCount: 0,
      claimedCount: 0,
      skipped: true,
      reason: 'QUEUE_LOCK_BUSY'
    };
  }
  claimed.forEach(function(event) {
    processSingleQueueEvent_(event, correlationId);
  });
  return {
    workerId: workerId,
    recoveredCount: recovered.length,
    claimedCount: claimed.length
  };
}

function processReleaseTestEventById_(
  eventType,
  eventId,
  options
) {
  assertReleaseTestTriggersStopped_();
  if (eventType === 'PROACTIVE_SEND') {
    ProactiveMessageService.assertManualTestReady();
  }
  var now = new Date();
  var workerId =
    'release-test-' + eventType + ':' + generateUuidV4();
  var correlationId = generateUuidV4();
  var claimedEvent;
  try {
    claimedEvent = QueueService.claimEventById(
      eventType,
      eventId,
      workerId,
      now,
      options && options.expectedClaimFingerprint
    );
  } catch (error) {
    var normalized = normalizeError(error);
    if (normalized.code !== 'QUEUE_LOCK_BUSY') {
      throw normalized;
    }
    return {
      eventType: eventType,
      claimedCount: 0,
      status: null,
      errorCode: null,
      skipped: true,
      reason: 'QUEUE_LOCK_BUSY'
    };
  }
  if (!claimedEvent) {
    return {
      eventType: eventType,
      claimedCount: 0,
      status: null,
      errorCode: null,
      skipped: true,
      reason: 'TARGET_EVENT_NOT_CLAIMABLE'
    };
  }
  processSingleQueueEvent_(
    claimedEvent,
    correlationId,
    {
      allowProactiveTestProfile: Boolean(
        options && options.allowProactiveTestProfile
      )
    }
  );
  var settled = SheetRepository.getEventById(eventId);
  ensure(
    settled && settled.eventType === eventType,
    'STORAGE_DATA_CORRUPTED',
    'The release-test queue event disappeared after processing.'
  );
  var errorCode = settled.lastError &&
    settled.lastError.code
    ? String(settled.lastError.code)
    : null;
  return {
    eventType: eventType,
    claimedCount: 1,
    status: settled.status,
    errorCode: errorCode,
    skipped: settled.status !== 'DONE',
    reason: settled.status === 'DONE'
      ? 'PROCESSED'
      : 'PROCESSING_INCOMPLETE'
  };
}

function assertReleaseTestTriggersStopped_() {
  var triggers = ScriptApp.getProjectTriggers();
  ensure(
    triggers.length === 0,
    'CONFIG_MISSING',
    'Release-test operators require every project trigger to be stopped.',
    { reason: 'RELEASE_TEST_TRIGGERS_ACTIVE' }
  );
}

function assessDeadQueueEvent(eventId) {
  return QueueService.assessDeadEventRecovery(eventId);
}

function requeueDeadChatReply(eventId, manualRequestId) {
  return QueueService.requeueDeadAsNewEvent(eventId, manualRequestId, new Date());
}

function assessDeadDiaryGeneration(eventId) {
  return DiaryService.assessDeadGeneration(eventId);
}

function repairDeadDiaryGeneration(eventId, manualRequestId) {
  return DiaryService.repairDeadGeneration(eventId, manualRequestId);
}

function assessCompletedDiaryGeneration(eventId) {
  return DiaryService.assessCompletedGeneration(eventId);
}

function inspectUnresolvedProactiveDeliveries() {
  return ProactiveMessageService.inspectUnresolvedDeliveries();
}

function quarantineUnresolvedProactiveDeliveries() {
  return ProactiveMessageService.quarantineUnresolvedDeliveries();
}

function reconcileCompletedDiaryGeneration(eventId) {
  return DiaryService.reconcileCompletedGeneration(eventId);
}

function repairDiaryGenerationBacklog() {
  return DiaryService.repairGenerationBacklog();
}

function repairNextDeadDiaryGeneration() {
  return DiaryService.repairNextDeadGeneration();
}

function resumeDiaryNarrativeLengthRetries() {
  return QueueService.expediteDiaryNarrativeLengthRetries(new Date());
}

function processSingleQueueEvent_(event, correlationId, options) {
  try {
    var result = dispatchQueueEvent_(event, options);
    postDispatchSuccess_(event, result);
    QueueService.markDone(event.eventId, result, event.lockedBy);
    AppLogger.writeDebugLog('INFO', 'processQueueJob', 'Queue event completed.', {
      eventType: event.eventType,
      status: 'DONE'
    }, correlationId, event.eventId);
  } catch (error) {
    if (recordLeaseLost_(event, error, correlationId)) {
      return;
    }
    try {
      handleQueueFailure_(event, error, correlationId);
    } catch (transitionError) {
      if (recordLeaseLost_(event, transitionError, correlationId)) {
        return;
      }
      throw transitionError;
    }
  }
}

function dispatchQueueEvent_(event, options) {
  var nowIso = toIsoStringInTokyo(new Date());
  if (event.eventType === 'CHAT_REPLY') {
    return ChatService.processQueuedReply(event.payload, {
      now: nowIso,
      eventId: event.eventId,
      leaseToken: event.lockedBy
    });
  }
  if (event.eventType === 'MEMORY_EXTRACT') {
    return MemoryService.extract(event.payload, {
      eventId: event.eventId,
      leaseToken: event.lockedBy
    });
  }
  if (event.eventType === 'DIARY_GENERATE') {
    return DiaryService.generate(event.payload, {
      eventId: event.eventId,
      leaseToken: event.lockedBy
    });
  }
  if (event.eventType === 'MORNING_WEATHER_SEND') {
    return MorningWeatherService.process(event);
  }
  if (event.eventType === 'PROACTIVE_SEND') {
    return dispatchProactiveSend_(event, nowIso, options);
  }
  if (event.eventType === 'WEEKLY_BACKUP') {
    return MaintenanceService.weeklyBackup(event.payload);
  }
  throw createAppError('VALIDATION_REQUEST_INVALID', 'Unsupported eventType: ' + event.eventType);
}

function postDispatchSuccess_(event, result) {
  if (event.eventType === 'MEMORY_EXTRACT' && event.payload && event.payload.lastMessageId) {
    SheetRepository.updateUserState({
      last_memory_cursor: event.payload.lastMessageId
    });
  }
  if (event.eventType === 'PROACTIVE_SEND' && result && result.sent) {
    return;
  }
  if (
    event.eventType === 'PROACTIVE_SEND' &&
    result &&
    result.reason === 'DELIVERY_IN_PROGRESS'
  ) {
    throw createAppError(
      'PROACTIVE_DELIVERY_UNRESOLVED',
      'A proactive delivery marker is still owned by another lifecycle.',
      { reason: 'DELIVERY_IN_PROGRESS' }
    );
  }
}

function dispatchProactiveSend_(event, nowIso, options) {
  var preparation = ProactiveMessageService.prepareDispatch(
    event.payload,
    nowIso,
    {
      eventId: event.eventId,
      leaseToken: event.lockedBy,
      allowTestProfile: Boolean(
        options && options.allowProactiveTestProfile
      )
    }
  );

  if (preparation.reason === 'MAIL_QUOTA_EXHAUSTED') {
    throw createAppError(
      'MAIL_QUOTA_EXHAUSTED',
      'Mail quota is exhausted for proactive delivery.'
    );
  }

  if (!preparation.eligible || !preparation.message) {
    return {
      sent: false,
      duplicate: false,
      skipped: true,
      reason: preparation.reason,
      createdAt: preparation.createdAt || nowIso
    };
  }

  return ProactiveMessageService.send(preparation.message);
}

function handleQueueFailure_(event, error, correlationId) {
  var normalized = normalizeError(error, 'UNKNOWN', 'Unexpected queue processing failure.');
  AppLogger.writeDebugLog('ERROR', 'processQueueJob', normalized.message, {
    eventType: event.eventType,
    code: normalized.code
  }, correlationId || normalized.correlationId, event.eventId);

  if (event.payload && event.payload.targetDate) {
    var usageDate = event.payload.targetDate;
    SheetRepository.incrementUsageDaily(usageDate, { errors: 1 });
  }

  if (!normalized.retryable) {
    QueueService.markDead(event.eventId, normalized, event.lockedBy);
    recordDiaryTerminalFailure_(event, normalized, correlationId);
    return;
  }

  var decision = RetryPolicy.getRetryDecision(
    normalized,
    Number(event.attemptCount || 0) + 1,
    new Date(),
    {
      eventType: event.eventType,
      payload: event.payload
    }
  );
  if (decision.action === 'DONE') {
    QueueService.markDone(event.eventId, {
      createdAt: toIsoStringInTokyo(new Date())
    }, event.lockedBy);
    return;
  }
  if (decision.action === 'DEAD') {
    QueueService.markDead(event.eventId, normalized, event.lockedBy);
    recordDiaryTerminalFailure_(event, normalized, correlationId);
    return;
  }
  QueueService.markRetry(
    event.eventId,
    normalized,
    decision.nextAttemptAt,
    event.lockedBy
  );
}

function recordLeaseLost_(event, error, correlationId) {
  var normalized = normalizeError(error);
  if (
    normalized.code !== 'QUEUE_LOCK_BUSY' ||
    !normalized.details ||
    normalized.details.reason !== 'QUEUE_LEASE_MISMATCH'
  ) {
    return false;
  }
  AppLogger.writeDebugLog(
    'WARN',
    'processQueueJob',
    'Queue result was discarded because this worker no longer owns the event lease.',
    {
      eventType: event && event.eventType ? event.eventType : 'UNKNOWN',
      code: normalized.code,
      reason: normalized.details.reason
    },
    correlationId || normalized.correlationId,
    event && event.eventId ? event.eventId : null
  );
  return true;
}

function recordDiaryTerminalFailure_(event, error, correlationId) {
  if (!event || event.eventType !== 'DIARY_GENERATE') {
    return null;
  }
  try {
    return DiaryService.markFailed(event.payload);
  } catch (failureError) {
    var normalized = normalizeError(failureError);
    AppLogger.writeDebugLog(
      'WARN',
      'processQueueJob',
      'Diary terminal state could not be reconciled after a queue failure.',
      {
        eventType: 'DIARY_GENERATE',
        queueErrorCode: error && error.code ? error.code : 'UNKNOWN',
        reconciliationErrorCode: normalized.code
      },
      correlationId,
      event.eventId
    );
    return null;
  }
}

function getQueueBatchSize_() {
  try {
    var config = ConfigRepository.getByKey('QUEUE_BATCH_SIZE');
    return config && config.value != null ? Number(config.value) : 3;
  } catch (error) {
    return 3;
  }
}
