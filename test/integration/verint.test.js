/* eslint no-process-env: 0 */
const http = require('http');
const { GenericContainer, Wait } = require('testcontainers');
const {
  SQSClient, CreateQueueCommand, DeleteQueueCommand, SendMessageCommand, ReceiveMessageCommand
} = require('@aws-sdk/client-sqs');
const { Consumer } = require('sqs-consumer');
const fs = require('fs');
const path = require('path');

jest.mock('uuid', () => ({ v4: () => 'integration-test-uuid' }));

const wsdlPath = path.join(__dirname, '../fixtures/verint-online-forms.wsdl');

describe('Verint message integration', () => {
  jest.setTimeout(120000);
  const environment = { ...process.env };
  const events = [];
  const files = {
    '/files/one': Buffer.from([0, 1, 2, 255]),
    '/files/two': Buffer.from('second file')
  };
  const soapRequests = [];
  let server;
  let baseUrl;
  let container;
  let sqs;
  let queueUrl;
  let resolver;
  let config;
  let consumer;
  let createConsumer;
  let queueNumber = 0;
  let messageId;
  let httpFailure;
  let soapFailure;
  let tokenRequest;

  beforeAll(async () => {
    container = await new GenericContainer('ministackorg/ministack:1.5.30')
      .withExposedPorts(4566)
      .withWaitStrategy(Wait.forHttp('/_ministack/health', 4566))
      .withStartupTimeout(120000)
      .start();
    const endpoint = `http://${container.getHost()}:${container.getMappedPort(4566)}`;
    server = http.createServer((request, response) => {
      const requestUrl = new URL(request.url, 'http://127.0.0.1');

      if (request.method === 'GET' && requestUrl.pathname === '/forms.wsdl') {
        response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
        response.end(fs.readFileSync(wsdlPath, 'utf8'));
        return;
      }

      if (request.method === 'GET' && requestUrl.pathname === '/fl.wsdl') {
        response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
        response.end(fs.readFileSync(path.join(__dirname, '../fixtures/verint-fl.wsdl'), 'utf8'));
        return;
      }

      if (request.method === 'POST' && requestUrl.pathname === '/forms') {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => {
          const action = String(request.headers.soapaction || '');
          const operation = action.includes('/Get') ? 'Get' : 'Create';
          soapRequests.push({ action, authorization: request.headers.authorization, body });
          events.push(operation);
          const responseBody = operation === 'Get' ? `
            <dfor:GetResponse xmlns:dfor="http://kana.com/dforms">
              <dfor:caseid>CASE-001</dfor:caseid>
            </dfor:GetResponse>` : `
            <dfor:CreateResponse xmlns:dfor="http://kana.com/dforms">
              <dfor:status>success</dfor:status>
              <dfor:ref>FORM-001</dfor:ref>
            </dfor:CreateResponse>`;
          response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
          response.end(`<?xml version="1.0" encoding="UTF-8"?>
            <SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
              <SOAP-ENV:Body>${responseBody}</SOAP-ENV:Body>
            </SOAP-ENV:Envelope>`);
        });
        return;
      }

      if (request.method === 'POST' && requestUrl.pathname === '/fl') {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => {
          const isNoteCreation = body.includes('FWTNoteToParentRef');
          const isDocumentUpload = !isNoteCreation;
          const operation = isNoteCreation ? 'createNotes' : 'addDocumentToRepository';
          soapRequests.push({ path: '/fl', body, authorization: request.headers.authorization });
          if (soapFailure === operation) {
            response.writeHead(500, { 'Content-Type': 'text/xml; charset=utf-8' });
            response.end(`<?xml version="1.0" encoding="UTF-8"?>
              <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
                <soap:Body><soap:Fault>
                  <faultcode>soap:Server</faultcode><faultstring>FL unavailable</faultstring>
                </soap:Fault></soap:Body>
              </soap:Envelope>`);
            return;
          }

          let operationResponse;
          if (isDocumentUpload) {
            const filename = body.match(/<[^>]*DocumentName[^>]*>(.*?)<\//)?.[1] || 'unknown';
            events.push(`upload ${filename}`);
            const documentNumber = events.filter(event => event.startsWith('upload ')).length;
            operationResponse = `<flt:FWTDocumentRef xmlns:flt="http://www.lagan.com/wsdl/FLTypes">
              DOC-${documentNumber}
            </flt:FWTDocumentRef>`;
          } else {
            events.push('note');
            operationResponse = `<flt:FWTNoteToParentRefResponse xmlns:flt="http://www.lagan.com/wsdl/FLTypes">
              NOTE-001
            </flt:FWTNoteToParentRefResponse>`;
          }

          response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
          response.end(`<?xml version="1.0" encoding="UTF-8"?>
            <SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
              <SOAP-ENV:Body>${operationResponse}</SOAP-ENV:Body>
            </SOAP-ENV:Envelope>`);
        });
        return;
      }

      events.push(`${request.method} ${request.url}`);
      if (httpFailure === request.url) {
        response.writeHead(500);
        response.end('Service unavailable');
      } else if (request.url === '/token' && request.method === 'POST') {
        let body = '';
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => {
          tokenRequest = { headers: request.headers, body: Object.fromEntries(new URLSearchParams(body)) };
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ access_token: 'vault-token' }));
        });
      } else if (files[request.url] && request.headers.authorization === 'Bearer vault-token') {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        response.end(files[request.url]);
      } else {
        response.writeHead(401);
        response.end();
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    Object.assign(process.env, {
      SEND_TO_VERINT: 'true',
      AWS_REGION: 'eu-west-2',
      AWS_ENDPOINT_URL_SQS: endpoint,
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false',
      ACCESS_KEY_ID: 'test',
      SECRET_ACCESS_KEY: 'test',
      VERINT_WSDL: `${baseUrl}/forms.wsdl`,
      VERINT_ENDPOINT: `${baseUrl}/forms`,
      VERINT_FL_WSDL: `${baseUrl}/fl.wsdl`,
      VERINT_FL_ENDPOINT: `${baseUrl}/fl`,
      VERINT_API_USER: 'test-user',
      VERINT_API_PASSWORD: 'test-password',
      KEYCLOAK_TOKEN_URL: `${baseUrl}/token`,
      KEYCLOAK_USERNAME: 'vault-user',
      KEYCLOAK_PASSWORD: 'vault-password',
      KEYCLOAK_CLIENT_ID: 'vault-client',
      KEYCLOAK_SECRET: 'vault-secret',
      LOG_LEVEL: 'silent'
    });
    resolver = require('../../ims-resolver');
    config = require('../../config');
    sqs = new SQSClient({
      region: 'eu-west-2', endpoint, credentials: {
        accessKeyId: 'test', secretAccessKey: 'test'
      }
    });
    createConsumer = Consumer.create.bind(Consumer);
  });

  afterAll(async () => {
    process.env = environment;
    sqs?.destroy();
    try {
      if (server) {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      await container?.stop();
    }
  });

  beforeEach(async () => {
    const { QueueUrl } = await sqs.send(new CreateQueueCommand({
      QueueName: `verint-integration-${queueNumber++}`,
      Attributes: { VisibilityTimeout: '1' }
    }));
    const endpoint = new URL(process.env.AWS_ENDPOINT_URL_SQS);
    queueUrl = `${endpoint.origin}${new URL(QueueUrl).pathname}`;
    config.aws.sqs.queueUrl = queueUrl;
    events.length = 0;
    httpFailure = null;
    soapFailure = null;
    tokenRequest = null;
    jest.clearAllMocks();
    soapRequests.length = 0;
  });

  afterEach(async () => {
    consumer?.stop({ abort: true });
    consumer?.sqs.destroy();
    consumer = null;
    if (jest.isMockFunction(Consumer.create)) Consumer.create.mockRestore();
    if (queueUrl) {
      await sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
      queueUrl = null;
    }
  });

  const handleMessage = async message => {
    ({ MessageId: messageId } = await sqs.send(new SendMessageCommand({
      QueueUrl: queueUrl, MessageBody: message.Body
    })));
    let processingError;
    const processed = new Promise((resolve, reject) => {
      jest.spyOn(Consumer, 'create').mockImplementation(options => {
        consumer = createConsumer(options);
        consumer.once('message_processed', () => consumer.stop());
        consumer.once('processing_error', error => { processingError = error; consumer.stop(); });
        consumer.once('response_processed', resolve);
        consumer.once('error', reject);
        return consumer;
      });
    });
    resolver.start();
    await processed;
    if (processingError) {
      throw processingError.cause || processingError;
    }
    return message;
  };

  const messageWithAttachments = () => ({
    MessageId: 'message-001',
    Body: JSON.stringify({
      EformFields: [{ FieldName: 'CrimeType', FieldValue: 'Immigration' }],
      AdditionalPeople: [[{ Key: 'first_name', StringValue: 'Alex' }]],
      Attachments: [
        { name: 'one.pdf', url: `${baseUrl}/files/one` },
        { name: 'two.txt', url: `${baseUrl}/files/two` }
      ]
    })
  });

  it('processes a message through File Vault, forms and FL in order', async () => {
    const message = messageWithAttachments();

    await expect(handleMessage(message)).resolves.toBe(message);

    const remaining = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, WaitTimeSeconds: 0 }));
    expect(remaining.Messages || []).toEqual([]);
    expect(events).toEqual([
      'POST /token', 'GET /files/one', 'GET /files/two',
      'Create', 'Get', 'upload one.pdf', 'upload two.txt', 'note'
    ]);
    expect(tokenRequest.headers['content-type']).toContain('application/x-www-form-urlencoded');
    expect(tokenRequest.body).toEqual({
      username: 'vault-user',
      password: 'vault-password',
      grant_type: 'password',
      client_id: 'vault-client',
      client_secret: 'vault-secret'
    });
    const createRequest = soapRequests.find(({ action }) => action.includes('/Create'));
    const getRequest = soapRequests.find(({ action }) => action.includes('/Get'));
    expect(createRequest.body).toContain('<name>allegations</name>');
    expect(createRequest.body).toContain('<name>CrimeType</name>');
    expect(createRequest.body).toContain('<value>Immigration</value>');
    expect(createRequest.body).toContain('<name>otom_who_add_persons</name>');
    expect(createRequest.body).toContain('<value>Alex</value>');
    expect(getRequest.body).toContain('<ref>FORM-001</ref>');
    expect(createRequest.authorization).toBe(`Basic ${Buffer.from('test-user:test-password').toString('base64')}`);
    const flRequests = soapRequests.filter(request => request.path === '/fl');
    expect(flRequests).toHaveLength(3);
    expect(flRequests[0].body).toMatch(/<\w+:DocumentName>one\.pdf<\//);
    expect(flRequests[0].body).toContain(files['/files/one'].toString('base64'));
    expect(flRequests[1].body).toMatch(/<\w+:DocumentName>two\.txt<\//);
    expect(flRequests[1].body).toContain(files['/files/two'].toString('base64'));
    expect(flRequests[2].body).toMatch(/<\w+:ParentId>CASE-001<\//);
    expect(flRequests[2].body).toMatch(/<\w+:AttachmentIdentifier>DOC-1<\//);
    expect(flRequests[2].body).toMatch(/<\w+:AttachmentIdentifier>DOC-2<\//);
    expect(flRequests.every(request => request.authorization === createRequest.authorization)).toBe(true);
  });

  it('creates a form without contacting File Vault or FL when attachments are absent', async () => {
    const message = { Body: JSON.stringify({ EformFields: [{ FieldName: 'subject', FieldValue: 'Report' }] }) };

    await expect(handleMessage(message)).resolves.toBe(message);

    expect(events).toEqual(['Create']);
    const createRequest = soapRequests.find(({ action }) => action.includes('/Create'));
    expect(createRequest.body).toContain('<name>allegations</name>');
    expect(createRequest.body).toContain('<name>subject</name>');
    expect(createRequest.body).toContain('<value>Report</value>');
    expect(soapRequests.some(({ action }) => action.includes('/Get'))).toBe(false);
    expect(soapRequests.some(request => request.path === '/fl')).toBe(false);
  });

  it('does not create a form when a File Vault download fails', async () => {
    httpFailure = '/files/two';

    await expect(handleMessage(messageWithAttachments())).rejects.toThrow('status code 500');
    expect(events).toEqual(['POST /token', 'GET /files/one', 'GET /files/two']);
    expect(soapRequests).toHaveLength(0);
  });

  it('makes a message available for redelivery after note creation fails', async () => {
    soapFailure = 'createNotes';

    await expect(handleMessage(messageWithAttachments())).rejects.toThrow();
    expect(soapRequests.filter(request => (
      request.path === '/fl' && request.body.includes('FWTDocument')
    ))).toHaveLength(2);
    expect(soapRequests.filter(request => (
      request.path === '/fl' && request.body.includes('FWTNoteToParentRef')
    ))).toHaveLength(1);
    const response = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: queueUrl, WaitTimeSeconds: 5, MessageSystemAttributeNames: ['ApproximateReceiveCount']
    }));
    expect(response.Messages).toEqual([expect.objectContaining({
      MessageId: messageId,
      Attributes: expect.objectContaining({ ApproximateReceiveCount: '2' })
    })]);
  });
});
