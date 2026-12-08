/** Sanitized Data 360 REST response fixtures for adapter and discovery tests. */

export const versionsJson = JSON.stringify([
  { label: "Winter '26", version: '65.0', url: '/services/data/v65.0' },
  { label: "Summer '25", version: '64.0', url: '/services/data/v64.0' },
]);

export const versionsWrappedJson = JSON.stringify({
  result: [{ label: "Spring '26", version: 66, url: '/services/data/v66.0' }],
});

export const dataSpacesJson = JSON.stringify({
  records: [
    { id: '0Sp000000000001', apiName: 'default', label: 'Default Space', description: 'Primary data space', isDefault: true },
    { id: '0Sp000000000002', name: 'sales_space', label: 'Sales Space' },
  ],
  totalSize: 2,
});

export const dlosJson = JSON.stringify({
  records: [
    {
      name: 'Account_DLO__dll',
      label: 'Account DLO',
      category: 'Profile',
      dataSpace: 'default',
      sourceName: 'Salesforce CRM',
      fields: [
        { apiName: 'Id', label: 'Id', dataType: 'String', isPrimaryKey: true, isNullable: false },
        { name: 'Name', displayName: 'Account Name', type: 'String', required: true },
      ],
    },
    {
      apiName: 'Order_DLO__dll',
      label: 'Order DLO',
      dataSpace: 'sales_space',
      fieldDefinitions: [{ fieldName: 'Id', fieldType: 'String', primaryKey: true }],
    },
  ],
});

export const dmosJson = JSON.stringify({
  records: [
    {
      apiName: 'Account_DMO__dlm',
      label: 'Account DMO',
      category: 'Profile',
      dataSpace: 'default',
      isCustom: true,
      fields: [
        { apiName: 'Id', dataType: 'String', isPrimaryKey: true, isNullable: false },
        { apiName: 'Name', dataType: 'String' },
      ],
      relationships: [
        { targetObject: 'Contact_DMO__dlm', joinField: 'AccountId', cardinality: '1:N' },
      ],
    },
    {
      apiName: 'Contact_DMO__dlm',
      label: 'Contact DMO',
      dataSpace: 'default',
      fields: [
        { apiName: 'Id', dataType: 'String', isPrimaryKey: true },
        { apiName: 'AccountId', dataType: 'String' },
      ],
    },
    {
      apiName: 'Order_DMO__dlm',
      label: 'Order DMO',
      dataSpace: 'sales_space',
      fields: [{ apiName: 'AccountId', dataType: 'String' }],
    },
  ],
});

/** Live v68 per-DMO relationship shape, including source status. */
export const dmoRelationshipsJson = JSON.stringify({
  currentPageUrl: '/services/data/v68.0/ssot/data-model-objects/Account_DMO__dlm/relationships?limit=500',
  relationships: [{
    cardinality: 'ManyToOne',
    creationType: 'Standard',
    id: '0geDEMO000000001AAA',
    name: 'Account_ContactId_map_Contact_Id_N_1',
    owner: 'DataCloud',
    sourceField: { label: 'Contact', name: 'ContactId', type: 'MktDataModelField' },
    sourceObject: { keyQualifierField: null, label: 'Account', name: 'Account_DMO__dlm' },
    status: 'INACTIVE',
    targetField: { label: 'Id', name: 'Id', type: 'MktDataModelField' },
    targetObject: { keyQualifierField: null, label: 'Contact', name: 'Contact_DMO__dlm' },
  }],
  totalSize: 1,
});

export const mappingsJson = JSON.stringify({
  records: [
    {
      apiName: 'Account_Map',
      sourceObject: 'Account_DLO__dll',
      targetObject: 'Account_DMO__dlm',
      fieldMappings: [
        { sourceField: 'Id', targetField: 'Id' },
        { source: 'Name', target: 'Name', transformation: 'trim' },
      ],
    },
    { source: 'Order_DLO__dll', target: 'Order_DMO__dlm' },
  ],
});

export const dataStreamsJson = JSON.stringify({
  records: [
    {
      apiName: 'Account_Stream',
      label: 'Account Stream',
      connectorInfo: {
        connectorType: 'SalesforceDotCom',
        connectorDetails: { name: 'SalesforceDotCom_Home', type: 'SalesforceDotCom' },
      },
      dataSource: 'Salesforce_Home',
      targetDlo: 'Account_DLO__dll',
      status: 'Running',
      refreshRate: '15m',
    },
  ],
  totalSize: 1,
});

export const connectorCatalogJson = JSON.stringify({
  connectorInfoList: [
    { name: 'SalesforceDotCom', label: 'Salesforce CRM', releaseLevel: 'GA' },
    { name: 'CommerceCloud', label: 'Commerce Cloud', releaseLevel: 'GA' },
  ],
});

export const connectorConnectionsJson = JSON.stringify({
  connections: [{
    alias: 'Home',
    connectionStatus: 'Connected',
    connectorType: 'SalesforceDotCom',
    dataSource: 'Salesforce_Home',
    label: 'EPIC OrgFarm',
    name: 'SalesforceDotCom_Home',
  }],
  currentPageUrl: '/services/data/v65.0/ssot/connections?connectorType=SalesforceDotCom&limit=50&offset=0',
  totalSize: 1,
});

export const dataTransformsJson = JSON.stringify({
  records: [
    { apiName: 'Account_Transform', label: 'Account Transform', status: 'Active', description: 'Normalizes account names' },
  ],
  totalSize: 1,
});

// Live-shaped Calculated Insights page: items nest under `collection`, and
// the SQL `expression` must never be copied into an inventory row.
export const calculatedInsightsJson = JSON.stringify({
  collection: {
    items: [
      {
        apiName: 'Account_Engagement_Score',
        displayName: 'Account Engagement Score',
        dataSpace: 'default',
        definitionStatus: 'Active',
        calculatedInsightStatus: 'Active',
        lastRunStatus: 'Succeeded',
        lastRunDateTime: '2026-11-17T03:00:00.000Z',
        dimensions: [
          { dataSource: { sourceApiName: 'Account_DMO__dlm', type: 'DATA_MODEL' } },
        ],
        measures: [
          { dataSource: { sourceApiName: 'Contact_DMO__dlm', type: 'DATA_MODEL' } },
          { dataSource: { sourceApiName: 'Account_DMO__dlm', type: 'DATA_MODEL' } },
        ],
        expression: 'SELECT Id, COUNT(*) FROM Account_DMO__dlm GROUP BY Id',
      },
    ],
    total: 1,
  },
});

// Live-shaped Segments page. Forbidden fields are included on purpose: the
// normalizer must project them away (see projection.test.ts).
export const segmentsJson = JSON.stringify({
  segments: [
    {
      apiName: 'Engaged_Accounts_Segment',
      displayName: 'Engaged Accounts',
      description: 'Accounts with recent engagement',
      dataSpace: 'default',
      segmentOnApiName: 'Account_DMO__dlm',
      segmentStatus: 'Active',
      segmentType: 'Calculated',
      publishStatus: 'Published',
      publishInterval: 'DAILY',
      lookbackPeriod: '90 days',
      lastPublishedEndDateTime: '2026-11-17T02:00:00.000Z',
      segmentMembershipTable: 'Engaged_Accounts_Segment__dll',
      marketSegmentId: 'ms-001',
      includeCriteria: { combinator: 'AND', conditions: [{ field: 'Id' }] },
      parameters: { limit: 100 },
      createdBy: { id: '005DEMO000000001AAA' },
      lastModifiedBy: { id: '005DEMO000000002AAA' },
      lastSegmentMemberCount: 12345,
    },
  ],
  totalSize: 1,
  batchSize: 50,
  offset: 0,
});

// Live-shaped Activations page (no total). Forbidden identity fields are
// included on purpose: the normalizer must project them away.
export const activationsJson = JSON.stringify({
  activations: [
    {
      id: 'act-001',
      name: 'Engagement Email Activation',
      developerName: 'Engagement_Email_Activation',
      status: 'Active',
      activationType: 'Segment',
      processingType: 'Batch',
      refreshType: 'Daily',
      lastPublishStatus: 'Succeeded',
      dataSpaceName: 'default',
      segmentApiName: 'Engaged_Accounts_Segment',
      segmentId: 'seg-001',
      marketSegmentId: 'ms-001',
      activationTargetId: 'target-email-001',
      activationTargetName: 'Email Marketing Target',
      createdBy: { id: 'SENTINEL_USER' },
      lastModifiedBy: { id: 'SENTINEL_MODIFIER' },
    },
    {
      id: 'act-002',
      name: 'Survey Export Activation',
      developerName: 'Survey_Export_Activation',
      status: 'Paused',
      dataSpaceName: 'sales_space',
      segmentApiName: 'Repeat_Order_Buyers_Segment',
      activationTarget: { id: 'target-ads-002', name: 'Ads Platform Target' },
    },
  ],
  batchSize: 50,
  offset: 0,
});

export const activationTargetsJson = JSON.stringify({
  activationTargets: [
    {
      id: 'target-email-001',
      name: 'Email Marketing Target',
      description: 'Marketing email platform',
      platformName: 'Marketing Cloud',
      platformType: 'Email',
      status: 'Active',
      dataSpaceName: 'default',
    },
  ],
  batchSize: 50,
  offset: 0,
});

// Live-shaped Identity Resolution response (everything in one reply).
// Profile counts and filters are included on purpose: they must be dropped.
export const identityResolutionsJson = JSON.stringify({
  identityResolutions: [
    {
      id: 'ir-001',
      rulesetId: 'rs-001',
      label: 'Account Contact Matching',
      dataSpaceName: 'default',
      objectApiName: 'Account_DLO__dll',
      secondaryDmo: 'Contact_DMO__dlm',
      configurationType: 'Deterministic',
      rulesetStatus: 'Active',
      lastJobStatus: 'Succeeded',
      lastJobCompleted: '2026-11-17T03:00:00.000Z',
      doesRunAutomatically: true,
      isCaseSensitive: false,
      totalUnifiedProfiles: 987654,
      matchedSourceProfiles: 876543,
      knownUnifiedProfiles: 765432,
      anonymousUnifiedProfiles: 654321,
      consolidationRate: 42,
      sourceProfiles: 'SENTINEL_PROFILES',
      filters: 'SENTINEL_FILTERS',
      matchRules: [
        {
          label: 'Exact email',
          criteria: [
            { entityName: 'Contact_DLO__dll', fieldName: 'Email', matchMethodType: 'Exact' },
          ],
        },
      ],
      reconciliationRules: [
        {
          entityName: 'Account_DLO__dll',
          ruleType: 'Merge',
          linkDmoName: 'AccountContact_Link_DMO__dlm',
          unifiedDmoName: 'UnifiedAccountContact_DMO__dlm',
          fields: ['Id', 'Name'],
          sources: [{ name: 'Account_DLO__dll' }, { name: 'Contact_DLO__dll' }],
        },
      ],
    },
  ],
});

// Live-shaped Data Graph metadata (no paging). Bulky field lists and
// criteria are included on purpose: the normalizer must discard them.
export const dataGraphsJson = JSON.stringify({
  dataGraphMetadata: [
    {
      developerName: 'Account_Engagement_Graph',
      description: 'Accounts with their contacts and orders',
      dataspaceName: 'default',
      status: 'Active',
      version: '1',
      primaryObjectName: 'Account_DMO__dlm',
      primaryObjectType: 'DataModelObject',
      idDmoName: 'Account_Engagement_Graph_Ids__dll',
      valuesDmoName: 'Account_Engagement_Graph_Values__dll',
      filterCriteria: 'SENTINEL_FILTER',
      recencyCriteria: 'SENTINEL_RECENCY',
      extendedProperties: { note: 'SENTINEL_EXTENDED' },
      dgObject: {
        memberDmoName: 'Account_DMO__dlm',
        relatedObjects: [{ developerName: 'Contact_DMO__dlm' }],
        fields: [{ name: 'SENTINEL_FIELD' }],
      },
      idsDmo: { fields: [{ name: 'SENTINEL_ID_FIELD' }] },
      valuesDmo: { fields: [{ name: 'SENTINEL_VALUE_FIELD' }] },
    },
  ],
});

// Live-shaped Data Actions page (server paging ignored by DCAT; forbidden
// trigger/identity fields included on purpose to prove projection).
export const dataActionsJson = JSON.stringify({
  dataActions: [
    {
      developerName: 'Account_Engagement_Action',
      masterLabel: 'Account Engagement Action',
      description: 'React to engagement changes',
      dataActionStatus: 'Active',
      lastActionStatusDateTime: '2026-11-17T03:00:00.000Z',
      lastActionStatusErrorCode: null,
      isRealTimeAction: false,
      dataSpaceDevName: 'default',
      subscriberKey: 'SENTINEL_KEY',
      externalRecordIdentifier: 'SENTINEL_ID',
      actionConditionExpression: 'SENTINEL_EXPR',
      eventTriggerCondition: 'SENTINEL_TRIGGER',
      dataActionProjectedFields: ['SENTINEL_FIELD'],
      dataActionSources: [
        { objectName: 'Account_DMO__dlm', objectType: 'DataModelObject', subscriptionModes: ['Batch'] },
      ],
      dataActionEnrichmentProperties: [
        { dataGraphApiName: 'Account_Engagement_Graph', dataActionRelationshipEdges: ['SENTINEL_EDGE'] },
      ],
      actionConditions: [
        { dataGraphName: 'Account_Engagement_Graph', fieldName: 'f', value: 'SENTINEL_VALUE' },
      ],
      dataActionTargets: ['Email_Send_Target'],
      objectId: 'SENTINEL_OBJECT_ID',
      objectLinkedUiRecordId: 'SENTINEL_UI_ID',
      objectLinkedUiRecordName: 'SENTINEL_UI_NAME',
    },
  ],
  currentPageUrl: '/services/data/v65.0/ssot/data-actions?dataspace=default',
});

export const dataActionTargetsJson = JSON.stringify({
  dataActionTargets: [
    {
      apiName: 'Email_Send_Target',
      label: 'Email Send Target',
      status: 'Active',
      type: 'Email',
      config: { targetEndpoint: 'https://SENTINEL.invalid/hook?token=SENTINEL_TOKEN', orgId: 'SENTINEL_ORG' },
    },
  ],
  currentPageUrl: '/services/data/v65.0/ssot/data-action-targets',
});

export const transformDetailJson = JSON.stringify({
  result: {
    id: '0TfTEST000000001AAA',
    apiName: 'Account_Transform',
    label: 'Account Transform',
    type: 'Batch',
    status: 'Active',
    lastRunStatus: 'Success',
    lastRunAt: '2026-11-17T01:30:00.000Z',
    inputObjects: ['Account_DLO__dll', 'Order_DLO__dll'],
    targetObjects: ['Account_DMO__dlm'],
    scheduleSummary: 'Daily at 02:00 UTC',
    transformDefinition: { nodes: [{ name: 'Clean Names', type: 'transform' }] },
    dataSpace: 'default',
    createdDate: '2026-09-01T09:00:00.000Z',
    LastModifiedDate: '2026-11-16T14:20:00.000Z',
    ownerName: 'architect@example.invalid',
  },
});

export const transformLiveDetailJson = JSON.stringify({
  result: {
    id: '1dtg7000001XCY5AAO',
    name: 'AccountTransform',
    label: 'Account Transform',
    type: 'BATCH',
    status: 'ACTIVE',
    lastRunStatus: 'NONE',
    definitions: [{
      name: 'AccountTransformDefinition',
      label: 'Account Transform Definition',
      type: 'STL',
      version: '56.0',
      nodes: {
        LOAD_DATASET0: {
          action: 'load',
          sources: [],
          parameters: {
            dataset: { name: 'Account_Home__dll', type: 'dataLakeObject' },
            fields: ['KQ_Id__c', 'CreatedById__c'],
            sampleDetails: { type: 'TopN', dataspace: 'default' },
          },
        },
        OUTPUT0: {
          action: 'outputD360',
          sources: ['LOAD_DATASET0'],
          parameters: {
            name: 'Account_Cleaned__dll',
            type: 'dataLakeObject',
            writeMode: 'OVERWRITE',
            fieldsMappings: [{ sourceField: 'KQ_Id__c', targetField: 'Id1__c' }],
          },
        },
      },
      outputDataObjects: [{
        name: 'Account_Cleaned__dll',
        label: 'Account Cleaned',
        type: 'dataLakeObject',
      }],
      ui: {
        nodes: {
          LOAD_DATASET0: {
            label: 'Account_Home',
            type: 'LOAD_DATASET',
            top: 112,
            left: 112,
            parameters: { sampleSize: 500 },
          },
          OUTPUT0: {
            label: 'Account_Cleaned',
            type: 'OUTPUT',
            top: 112,
            left: 252,
          },
        },
        connectors: [{ source: 'LOAD_DATASET0', target: 'OUTPUT0' }],
      },
    }],
  },
});

export const transformHistoriesJson = JSON.stringify({
  histories: [{
    requestId: 'req-1dtg7000001XCY5AAO',
    type: 'Batch',
    status: 'Success',
    startTime: '2026-11-26T02:53:50.000Z',
    endTime: '2026-11-26T02:53:55.000Z',
    processedRows: 1130,
    errorMessage: '',
  }],
  totalSize: 1,
});

export const transformRunHistoryJson = JSON.stringify({
  records: [
    {
      runId: 'run-1',
      runStatus: 'Success',
      startTime: '2026-11-17T02:00:04.000Z',
      endTime: '2026-11-17T02:03:19.000Z',
      processedRecords: 12840,
      message: 'Completed without errors.',
    },
    {
      runId: 'run-2',
      runStatus: 'Failure',
      startTime: '2026-11-16T02:00:02.000Z',
      endTime: '2026-11-16T02:01:11.000Z',
      processedRecords: 412,
      errorMessage: 'Source object was temporarily unavailable.',
    },
  ],
});

export const transformRunHistoryPage1Json = JSON.stringify({
  records: [{ runId: 'run-page-1', status: 'Success' }],
  nextToken: 'transform-page-2',
});

export const transformRunHistoryPage2Json = JSON.stringify({
  records: [{ runId: 'run-page-2', status: 'Failure' }],
});

export const transformScheduleJson = JSON.stringify({
  result: {
    frequency: 'Daily',
    timeZone: 'UTC',
    nextRunAt: '2026-11-18T02:00:00.000Z',
    lastRunAt: '2026-11-17T02:00:04.000Z',
    enabled: true,
  },
});

export const transformScheduleEmptyJson = JSON.stringify({ records: [] });

export const paginatedDlosPage1Json = JSON.stringify({
  records: [{ apiName: 'Page1_DLO__dll', fields: [] }],
  nextToken: 'page-2-token',
});

export const paginatedDlosPage2Json = JSON.stringify({
  records: [{ apiName: 'Page2_DLO__dll', fields: [] }],
});

export const dmosOffsetPage2Json = JSON.stringify({
  dataModelObject: [{ name: 'Page2_DMO__dlm', dataSpaceName: 'default', isEnabled: true, fields: [] }],
});

export const malformedApiJson = 'this is not json';

/** Salesforce answer for a valid DMO developer name that has no object-source-target maps. */
export const mappingNotFoundOutput = 'Salesforce CLI command failed: NOT_FOUND: Object Source Target Map not found for the given Target Object Dev Name : Account_DMO__dlm  ,';

export const forbiddenRestOutput = 'ERROR running api request rest: status code 403 Forbidden';

export const unsupportedRestOutput = 'ERROR running api request rest: (404) Not Found';
