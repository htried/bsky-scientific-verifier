import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand, DeleteCommand, PutCommandInput, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { NodeOAuthClient, NodeSavedState, NodeSavedSession } from '@atproto/oauth-client-node';
import { JoseKey } from '@atproto/jwk-jose';
import {
  getOrcidProfile,
  extractNameFromProfile,
  extractVerifiedInstitution,
  fetchOrcidWorks,
  searchPubmedByOrcid,
  fetchPubmedMetadata,
  storeVerificationData
} from './orcid-utils';
import {
  newSecret,
  sha256,
  hashesEqual,
  saveOrcidState,
  consumeOrcidState,
  createVerificationId,
  lookupVerificationId,
  consumeVerificationIdHash,
  getVerificationRecord,
  newLabelToken,
  verifyLabelToken,
  computeLabelInputs,
  publicSummary,
  LabelInputs
} from './verification-store';
// import { getBot, getLabeler } from './module-loader';
// import { getBot } from './module-loader';
// import { getBot } from './module-loader.js';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: {
    removeUndefinedValues: true
  }
});
const secretsClient = new SecretsManagerClient({
  region: process.env.AWS_REGION || 'us-east-1',
});

const CLIENT_ID = process.env.CLIENT_ID || '';
const REDIRECT_URI = process.env.REDIRECT_URI || 'https://bsky-scientific-verifier.vercel.app/api/orcid/callback';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://bsky-scientific-verifier.vercel.app';
const API_GATEWAY_URL = process.env.API_GATEWAY_URL || 'https://zpgkzlqawc.execute-api.us-east-1.amazonaws.com/prod';
const ATP_PROVIDER = process.env.ATP_PROVIDER || 'atproto';
const ORCID_PROVIDER = process.env.ORCID_PROVIDER || 'orcid';

// Initialize OAuth client
let oauthClient: NodeOAuthClient;

// Initialize bot and labeler
// let bot: Bot;
// let labeler: LabelerServer;

// Add this helper function at the top of the file
const getCorsHeaders = (origin: string | undefined) => ({
  'Access-Control-Allow-Origin': origin || '*',
  'Access-Control-Allow-Credentials': true,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
});

async function getJwksKeys(): Promise<string> {
  try {
    const response = await secretsClient.send(
      new GetSecretValueCommand({
        SecretId: 'bsky-scientific-verifier-jwks-keys',
        VersionStage: 'AWSCURRENT',
      })
    );
    
    if (!response.SecretString) {
      throw new Error('No secret string found for JWKS keys');
    }
    
    return response.SecretString;
  } catch (error) {
    console.error('Error fetching JWKS keys:', error);
    throw error;
  }
}

async function initializeOAuthClient() {
  // Fetch JWKS keys from Secrets Manager
  const jwksKeys = await getJwksKeys();
  const keys = JSON.parse(jwksKeys);

  oauthClient = new NodeOAuthClient({
    clientMetadata: {
      client_id: `${PUBLIC_URL}/oauth/client-metadata.json`,
      client_name: 'Bsky Scientific Verifier',
      client_uri: PUBLIC_URL,
      redirect_uris: [
        `${PUBLIC_URL}/api/atproto/callback`
      ],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'atproto openid', // Add openid scope
      application_type: 'web',
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_signing_alg: 'ES256',
      jwks_uri: `${PUBLIC_URL}/oauth/jwks.json`,
      dpop_bound_access_tokens: true,
    },
    keyset: await Promise.all([
      JoseKey.fromImportable(keys.ATP_PRIVATE_KEY_1, 'key1'),
      JoseKey.fromImportable(keys.ATP_PRIVATE_KEY_2, 'key2'),
      JoseKey.fromImportable(keys.ATP_PRIVATE_KEY_3, 'key3'),
    ]),
    stateStore: {
      async set(key: string, internalState: NodeSavedState) {
        const input: PutCommandInput = {
          TableName: process.env.OAUTH_STATE_TABLE,
          Item: {
            key,
            ...Object.fromEntries(
              Object.entries(internalState).filter(([_, value]) => value !== undefined)
            ),
            timestamp: Date.now()
          }
        };
        await docClient.send(new PutCommand(input));
      },
      async get(key: string) {
        const result = await docClient.send(new GetCommand({
          TableName: process.env.OAUTH_STATE_TABLE,
          Key: { key }
        }));
        return result.Item as NodeSavedState | undefined;
      },
      async del(key: string) {
        await docClient.send(new DeleteCommand({
          TableName: process.env.OAUTH_STATE_TABLE,
          Key: { key }
        }));
      }
    },
    sessionStore: {
      async set(key: string, value: NodeSavedSession) {
        const input: PutCommandInput = {
          TableName: process.env.OAUTH_SESSION_TABLE,
          Item: {
            key,
            ...Object.fromEntries(
              Object.entries(value).filter(([_, value]) => value !== undefined)
            ),
            timestamp: Date.now()
          }
        };
        await docClient.send(new PutCommand(input));
      },
      async get(key: string) {
        const result = await docClient.send(new GetCommand({
          TableName: process.env.OAUTH_SESSION_TABLE,
          Key: { key }
        }));
        return result.Item as NodeSavedSession | undefined;
      },
      async del(key: string) {
        await docClient.send(new DeleteCommand({
          TableName: process.env.OAUTH_SESSION_TABLE,
          Key: { key }
        }));
      }
    }
  });
}

interface OrcidTokenResponse {
  access_token: string;
  token_type: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  orcid: string;
}

// API Gateway passes headers through with the caller's casing
function getHeader(event: APIGatewayProxyEvent, name: string): string | undefined {
  const lower = name.toLowerCase();
  const entry = Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === lower);
  return entry?.[1] || undefined;
}

// Bluesky handle (domain name) or a did:plc / did:web identifier
const HANDLE_OR_DID = /^(did:[a-z]+:[a-zA-Z0-9._:%-]+|([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)$/;

type LabelAction = 'add' | 'update' | 'delete';

async function invokeLabeler(action: LabelAction, did: string, labels: LabelInputs): Promise<{ statusCode: number; body: string }> {
  const lambda = new LambdaClient({});
  const response = await lambda.send(new InvokeCommand({
    FunctionName: process.env.LABEL_LAMBDA_FUNCTION_NAME || 'bsky-scientific-verifier-label-handler',
    Payload: Buffer.from(JSON.stringify({ action, did, labels }))
  }));

  if (response.FunctionError || !response.Payload) {
    console.error('Label Lambda failed:', response.FunctionError);
    return { statusCode: 502, body: JSON.stringify({ error: 'Labeler failed' }) };
  }

  const result = JSON.parse(Buffer.from(response.Payload).toString());
  return {
    statusCode: result.statusCode || 200,
    body: typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? {})
  };
}

// async function handleLabels(request: LabelRequest): Promise<void> {
  // const bot = await getBot();
  // const labeler = await getLabeler();

  // try {
  //   const profile = await bot.getProfile(request.did);
    
  //   if (!profile) {
  //     throw new Error('Profile not found');
  //   }

  //   const labels = [];
    
  //   // Add verified scientist label
  //   labels.push('verified-scientist');

  //   // Add publication count label
  //   const pubCountLabel = getPubCountLabel(request.labels.numPublications);
  //   if (pubCountLabel) {
  //     labels.push(pubCountLabel);
  //   }

  //   // Add publication year range label if available
  //   if (request.labels.firstPubYear && request.labels.lastPubYear) {
  //     const yearRangeLabel = getYearRangeLabel(
  //       request.labels.firstPubYear,
  //       request.labels.lastPubYear
  //     );
  //     if (yearRangeLabel) {
  //       labels.push(yearRangeLabel);
  //     }
  //   }

    // // Add institution labels if available
    // if (request.labels.institutions) {
    //   for (const institution of request.labels.institutions) {
    //     labels.push({
    //       val: `institution-${institution.toLowerCase().replace(/\s+/g, '-')}`,
    //       src: process.env.LABELER_DID!,
    //       uri: `at://${request.did}/app.bsky.actor.profile/self`,
    //       neg: request.action === 'delete',
    //     });
    //   }
    // }

//     // If action is delete, negate all labels
//     // If action is add, apply new labels
//     // If action is update, do both
//     if (request.action === 'delete' || request.action === 'update') {
//       const allLabels = ['verified-scientist', 'publications-gte-twofifty', 'publications-onehundred-twofifty', 'publications-fifty-ninetynine', 'publications-ten-fortynine', 'publications-one-nine', 'publication-years-gte-twenty', 'publication-years-ten-nineteen', 'publication-years-five-nine', 'publication-years-zero-four'];
//       await profile.negateAccountLabels(allLabels);
//     }
//     if (request.action === 'add' || request.action === 'update') {
//       await profile.labelAccount(labels);
//     }
//   } catch (error) {
//     console.error('Error handling labels:', error);
//     throw error;
//   }
// }

// // Helper functions for label generation
// function getPubCountLabel(count: number): string {
//   if (count >= 250) return 'publications-gte-twofifty';
//   if (count >= 100) return 'publications-onehundred-twofifty';
//   if (count >= 50) return 'publications-fifty-ninetynine';
//   if (count >= 10) return 'publications-ten-fortynine';
//   return 'publications-one-nine';
// }

// function getYearRangeLabel(firstYear: number, lastYear: number): string {
//   const range = lastYear - firstYear;
//   if (range >= 20) return 'publication-years-gte-twenty';
//   if (range >= 10) return 'publication-years-ten-nineteen';
//   if (range >= 5) return 'publication-years-five-nine';
//   return 'publication-years-zero-four';
// }

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  // Handle OPTIONS request for CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    console.log('Handling OPTIONS request');
    return {
      statusCode: 200,
      headers: getCorsHeaders(event.headers.origin),
      body: ''
    };
  }

  try {
    // Initialize OAuth client if not already initialized
    if (!oauthClient) {
      console.log('Initializing OAuth client');
      await initializeOAuthClient();
      if (!oauthClient) {
        return {
          statusCode: 500,
          headers: getCorsHeaders(event.headers.origin),
          body: JSON.stringify({ error: 'Failed to initialize OAuth client' })
        };
      }
    }

    const { path, queryStringParameters } = event;
    console.log('Request:', event.httpMethod, path);
    
    if (path === '/oauth/client-metadata.json') {
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          ...getCorsHeaders(event.headers.origin)
        },
        body: JSON.stringify({
          client_id: `${PUBLIC_URL}/oauth/client-metadata.json`,
          client_name: 'Bsky Scientific Verifier',
          client_uri: PUBLIC_URL,
          redirect_uris: [
            `${PUBLIC_URL}/api/orcid/callback`,
            `${PUBLIC_URL}/api/atproto/callback`
          ],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: 'atproto',
          application_type: 'web',
          token_endpoint_auth_method: 'private_key_jwt',
          token_endpoint_auth_signing_alg: 'ES256',
          jwks_uri: `${PUBLIC_URL}/oauth/jwks.json`,
          dpop_bound_access_tokens: true,
        }),
      };
    }
    
    const json = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
      statusCode,
      headers: {
        'Content-Type': 'application/json',
        ...getCorsHeaders(event.headers.origin)
      },
      body: JSON.stringify(body)
    });

    if (path === '/oauth/authorize') {
      const provider = queryStringParameters?.provider || ORCID_PROVIDER;
      console.log('Using provider:', provider);
      
      if (provider === ORCID_PROVIDER) {
        // State is single-use and checked in the ORCID callback; the frontend also pins it
        // to the browser in a cookie so a callback can't be replayed from another browser
        const state = newSecret();
        await saveOrcidState(state);

        // Construct ORCID authorization URL
        const authUrl = new URL(process.env.OAUTH_AUTH_URL || 'https://orcid.org/oauth/authorize');
        authUrl.searchParams.append('client_id', CLIENT_ID);
        authUrl.searchParams.append('response_type', 'code');
        authUrl.searchParams.append('scope', 'openid');
        authUrl.searchParams.append('redirect_uri', `${PUBLIC_URL}/api/orcid/callback`);
        authUrl.searchParams.append('state', state);
        
        return json(200, { authUrl: authUrl.toString(), state });
      } else if (provider === ATP_PROVIDER) {
        // Only the handle and the verification id from the ORCID callback are accepted here;
        // everything about the scientist comes from the stored ORCID record
        const handle = queryStringParameters?.handle?.trim().replace(/^@/, '').toLowerCase();
        if (!handle || !HANDLE_OR_DID.test(handle)) {
          return json(400, { error: 'A valid Bluesky handle is required' });
        }

        const verificationId = getHeader(event, 'x-verification-id');
        const pending = verificationId ? await lookupVerificationId(verificationId) : undefined;
        if (!pending) {
          return json(401, { error: 'ORCID verification missing or expired; please sign in with ORCID again' });
        }

        const record = await getVerificationRecord(pending.orcidId);
        if (record?.verification_status !== 'pending_bluesky') {
          return json(409, { error: 'This ORCID verification is no longer pending; please sign in with ORCID again' });
        }

        if (!oauthClient.keyset) {
          throw new Error('OAuth client keyset not initialized');
        }

        // The atproto client keeps this app state server-side (OAuth state table) and hands it
        // back from callback(), so it can't be altered by the browser
        const appState = JSON.stringify({ vh: pending.idHash, handle });
        console.log('Initializing Bluesky authorization');
        const authUrl = await oauthClient.authorize(handle, {
          state: appState,
          scope: 'atproto',
          redirect_uri: `${PUBLIC_URL}/api/atproto/callback`
        });

        return json(200, { authUrl: authUrl.toString() });
      } else {
        return json(400, { error: 'Invalid provider' });
      }
    } else if (path === '/oauth/callback') {
      // Handle callback
      const { code, state, provider = ORCID_PROVIDER } = queryStringParameters || {};
      console.log('Callback provider:', provider);
      
      if (!code || !state) {
        console.error('Missing required callback parameters');
        return json(400, { error: 'Missing required parameters' });
      }

      if (provider === ORCID_PROVIDER) {
        if (!(await consumeOrcidState(state))) {
          return json(400, { error: 'Invalid or expired ORCID login state; please try again' });
        }

        // Exchange authorization code for access token
        const tokenUrl = process.env.OAUTH_TOKEN_URL || 'https://orcid.org/oauth/token';
        const orcidClientId = process.env.CLIENT_ID;
        const orcidClientSecret = process.env.CLIENT_SECRET;
        
        if (!orcidClientId || !orcidClientSecret) {
          return json(500, { error: 'ORCID client credentials not configured' });
        }

        const authHeader = Buffer.from(`${orcidClientId}:${orcidClientSecret}`).toString('base64');
        
        const tokenResponse = await fetch(tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': `Basic ${authHeader}`
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: `${PUBLIC_URL}/api/orcid/callback`
          }).toString()
        });

        if (!tokenResponse.ok) {
          console.error('Token exchange failed:', await tokenResponse.text());
          return json(400, { error: 'Failed to exchange authorization code for token' });
        }

        const tokenData = await tokenResponse.json() as OrcidTokenResponse;
        // The ORCID iD comes from ORCID's token response, never from the client
        const orcidId = tokenData.orcid;

        if (!tokenData.access_token || !orcidId) {
          return json(400, { error: 'No access token or ORCID ID in response' });
        }

        // Get ORCID profile and related data
        const profile = await getOrcidProfile(orcidId);
        if (!profile) {
          return json(400, { error: 'Failed to get ORCID profile' });
        }

        const name = extractNameFromProfile(profile);
        const institutions = await extractVerifiedInstitution(orcidId);
        const works = await fetchOrcidWorks(orcidId);
        const pubmedSearch = await searchPubmedByOrcid(orcidId);
        const pubmedArticles = pubmedSearch ? await fetchPubmedMetadata(pubmedSearch.esearchresult.idlist) : [];

        // Keep track of an account that already carries labels for this ORCID iD, so that
        // re-verifying with a different Bluesky account moves the labels instead of copying them
        const existing = await getVerificationRecord(orcidId);

        // Store the server-fetched record; this replaces any earlier record for the iD, which
        // also revokes its label token. ORCID tokens aren't needed after this and aren't stored.
        await storeVerificationData(
          orcidId,
          '', // Bluesky handle is bound in the Bluesky callback
          '', // Bluesky DID is bound in the Bluesky callback
          {
            name,
            institutions,
            works,
            pubmed_articles: pubmedArticles,
            // orcid-utils' client rejects undefined attributes, so only set this when present
            ...(existing?.labeledDid ? { labeledDid: existing.labeledDid } : {}),
            verification_status: 'pending_bluesky'
          }
        );

        const verificationId = await createVerificationId(orcidId);

        return json(200, { verificationId, status: 'pending_bluesky' });
      } else if (provider === ATP_PROVIDER) {
        const iss = queryStringParameters?.iss;
        if (!iss) {
          return json(400, { error: 'Missing iss parameter' });
        }

        if (!oauthClient.keyset) {
          throw new Error('OAuth client keyset not initialized');
        }

        // Verifies the code against the stored PKCE/DPoP state and checks that the token's
        // subject is the DID the handle resolved to and that iss is that DID's auth server
        const { session, state: appStateRaw } = await oauthClient.callback(new URLSearchParams({ code, state, iss }));
        const did = session.did;

        try {
          let appState: { vh?: string; handle?: string } = {};
          try {
            appState = JSON.parse(appStateRaw || '{}');
          } catch {
            // Fall through to the check below
          }

          // The browser finishing the Bluesky login must be the one that did the ORCID login
          const verificationId = getHeader(event, 'x-verification-id');
          if (!appState.vh || !verificationId || !hashesEqual(sha256(verificationId), appState.vh)) {
            return json(403, { error: 'Bluesky login does not match this browser\'s ORCID verification' });
          }

          const orcidId = await consumeVerificationIdHash(appState.vh);
          if (!orcidId) {
            return json(401, { error: 'ORCID verification expired; please sign in with ORCID again' });
          }

          const { labelToken, labelTokenHash, labelTokenExpiresAt } = newLabelToken(orcidId);

          let record: Record<string, any> | undefined;
          try {
            const updated = await docClient.send(new UpdateCommand({
              TableName: process.env.VERIFICATION_TABLE,
              Key: { orcidId },
              UpdateExpression: 'SET blueskyDid = :did, blueskyHandle = :handle, verification_status = :verified, ' +
                'verifiedAt = :now, labelTokenHash = :tokenHash, labelTokenExpiresAt = :tokenExpiresAt REMOVE #session',
              ConditionExpression: 'verification_status = :pending',
              ExpressionAttributeNames: { '#session': 'session' },
              ExpressionAttributeValues: {
                ':did': did,
                ':handle': appState.handle || did,
                ':verified': 'verified',
                ':pending': 'pending_bluesky',
                ':now': new Date().toISOString(),
                ':tokenHash': labelTokenHash,
                ':tokenExpiresAt': labelTokenExpiresAt
              },
              ReturnValues: 'ALL_NEW'
            }));
            record = updated.Attributes;
          } catch (error: any) {
            if (error?.name === 'ConditionalCheckFailedException') {
              return json(409, { error: 'This ORCID verification is no longer pending; please sign in with ORCID again' });
            }
            throw error;
          }

          // One ORCID iD labels one account: clear labels from a previously bound account
          if (record?.labeledDid && record.labeledDid !== did) {
            try {
              const result = await invokeLabeler('delete', record.labeledDid, computeLabelInputs(record));
              if (result.statusCode < 300) {
                await docClient.send(new UpdateCommand({
                  TableName: process.env.VERIFICATION_TABLE,
                  Key: { orcidId },
                  UpdateExpression: 'REMOVE labeledDid'
                }));
              } else {
                console.error('Failed to clear labels from previously bound account:', result.body);
              }
            } catch (error) {
              console.error('Failed to clear labels from previously bound account:', error);
            }
          }

          console.log('Bound Bluesky account to ORCID verification');
          return json(200, { success: true, labelToken, status: 'verified' });
        } finally {
          // Logging in only had to prove control of the DID; revoke the tokens and delete
          // them from the session store rather than keeping them around
          try {
            await session.signOut();
          } catch (error) {
            console.error('Failed to revoke Bluesky session:', error);
          }
        }
      } else {
        return json(400, { error: 'Invalid provider' });
      }
    } else if (path === '/verification') {
      // Read-only view of the stored record for the frontend, authorized by the same secrets
      const labelToken = getHeader(event, 'x-label-token');
      if (labelToken) {
        const record = await verifyLabelToken(labelToken);
        return record
          ? json(200, publicSummary(record, true))
          : json(401, { error: 'Verification expired or revoked; please verify again' });
      }

      const verificationId = getHeader(event, 'x-verification-id');
      const pending = verificationId ? await lookupVerificationId(verificationId) : undefined;
      const record = pending ? await getVerificationRecord(pending.orcidId) : undefined;
      return record?.verification_status === 'pending_bluesky'
        ? json(200, publicSummary(record, false))
        : json(401, { error: 'ORCID verification missing or expired; please sign in with ORCID again' });
    } else if (path === '/labels') {
      // Caller must hold the label token issued by the Bluesky callback, which proves they
      // logged in as both the ORCID iD and the DID. Labels are computed from the stored
      // record; anything else in the request body is ignored.
      const labelToken = getHeader(event, 'x-label-token');
      const record = labelToken ? await verifyLabelToken(labelToken) : undefined;
      if (!record) {
        return json(401, { error: 'Verification expired or revoked; please verify again' });
      }

      let action: unknown;
      try {
        action = JSON.parse(event.body || '{}').action;
      } catch {
        return json(400, { error: 'Invalid request body' });
      }
      if (action !== 'add' && action !== 'update' && action !== 'delete') {
        return json(400, { error: 'action must be add, update, or delete' });
      }

      const result = await invokeLabeler(action, record.blueskyDid, computeLabelInputs(record));

      if (result.statusCode < 300) {
        await docClient.send(new UpdateCommand({
          TableName: process.env.VERIFICATION_TABLE,
          Key: { orcidId: record.orcidId },
          ...(action === 'delete'
            ? { UpdateExpression: 'REMOVE labeledDid' }
            : { UpdateExpression: 'SET labeledDid = :did', ExpressionAttributeValues: { ':did': record.blueskyDid } })
        }));
      }

      return {
        statusCode: result.statusCode,
        headers: {
          ...getCorsHeaders(event.headers.origin),
          'Content-Type': 'application/json'
        },
        body: result.body
      };
    } else {
      console.error('Invalid path:', path);
      return {
        statusCode: 404,
        headers: {
          'Content-Type': 'application/json',
          ...getCorsHeaders(event.headers.origin)
        },
        body: JSON.stringify({ error: 'Not found' })
      };
    }

    // Add default return statement
    return {
      statusCode: 404,
      headers: {
        'Content-Type': 'application/json',
        ...getCorsHeaders(event.headers.origin)
      },
      body: JSON.stringify({ error: 'Not found' })
    };
  } catch (error: any) {
    console.error('Error:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      stack: error.stack
    });
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        ...getCorsHeaders(event.headers.origin)
      },
      body: JSON.stringify({ 
        error: 'Internal server error',
        details: error.message
      })
    };
  }
};
