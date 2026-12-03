import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class BackendStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Create DynamoDB tables
    const stateTable = new dynamodb.Table(this, 'OAuthStateTable', {
      partitionKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'ttl',
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    });

    // Add GSI for timestamp-based queries
    stateTable.addGlobalSecondaryIndex({
      indexName: 'TimestampIndex',
      partitionKey: { name: 'timestamp', type: dynamodb.AttributeType.NUMBER },
      sortKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL
    });

    const sessionTable = new dynamodb.Table(this, 'OAuthSessionTable', {
      partitionKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    });

    const verificationTable = new dynamodb.Table(this, 'VerificationTable', {
      partitionKey: { name: 'orcidId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    });

    // Add GSI for blueskyHandle
    verificationTable.addGlobalSecondaryIndex({
      indexName: 'BlueskyHandleIndex',
      partitionKey: { name: 'blueskyHandle', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL
    });

    // Label handler (Python) is deployed outside this stack via package-lambda.sh
    const labelHandler = lambda.Function.fromFunctionName(
      this, 'LabelHandler', process.env.LABEL_LAMBDA_FUNCTION_NAME || 'bsky-scientific-verifier-label-handler'
    );

    // Create Lambda function
    const oauthHandler = new lambda.Function(this, 'OAuthHandler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      // ORCID callback makes several sequential ORCID/PubMed calls and /labels waits on the
      // Python labeler, so the 3s default times out; API Gateway caps integrations at 29s anyway
      timeout: cdk.Duration.seconds(29),
      memorySize: 256,
      logGroup: new logs.LogGroup(this, 'OAuthHandlerLogs', {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.DESTROY
      }),
      // Bundling copies dist/* to the asset root, so index.js lives at the top level
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda'), {
        bundling: {
          image: cdk.DockerImage.fromRegistry('node:22'),
          command: [
            'bash', '-c', [
              'cd /asset-input',
              'npm install',
              'npm run build',
              'cp -r dist/* /asset-output/',
              'ls -la /asset-output/'
            ].join(' && ')
          ],
          user: 'root',
          outputType: cdk.BundlingOutput.NOT_ARCHIVED,
          local: {
            tryBundle(outputDir: string) {
              try {
                // dist/index.js is an esbuild bundle; its only externals are @aws-sdk/* clients,
                // which the Node.js Lambda runtime provides, so node_modules isn't shipped
                const distPath = path.join(__dirname, '../lambda/dist');
                
                if (!fs.existsSync(distPath)) {
                  console.error('dist directory does not exist:', distPath);
                  return false;
                }

                console.log('Copying dist directory contents from:', distPath);
                console.log('To output directory:', outputDir);
                fs.cpSync(distPath, outputDir, { recursive: true });

                console.log('Contents of output directory:', fs.readdirSync(outputDir));
                return true;
              } catch (err) {
                console.error('Local bundling failed:', err);
                return false;
              }
            }
          }
        }
      }),
      environment: {
        OAUTH_STATE_TABLE: stateTable.tableName,
        OAUTH_SESSION_TABLE: sessionTable.tableName,
        CLIENT_ID: process.env.CLIENT_ID || '',
        CLIENT_SECRET: process.env.CLIENT_SECRET || '',
        PUBLIC_URL: process.env.PUBLIC_URL || 'https://bsky-scientific-verifier.vercel.app',
        REDIRECT_URI: process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL}/api/orcid/callback` : 'https://bsky-scientific-verifier.vercel.app/api/orcid/callback',
        OAUTH_AUTH_URL: process.env.OAUTH_AUTH_URL || 'https://orcid.org/oauth/authorize',
        OAUTH_TOKEN_URL: process.env.OAUTH_TOKEN_URL || 'https://orcid.org/oauth/token',
        OAUTH_USERINFO_URL: process.env.OAUTH_USERINFO_URL || 'https://orcid.org/oauth/userinfo',
        ATP_HANDLE_RESOLVER: process.env.ATP_HANDLE_RESOLVER || 'https://bsky.social',
        ATP_PROVIDER: 'atproto',
        ORCID_PROVIDER: 'orcid',
        VERIFICATION_TABLE: verificationTable.tableName,
        LABEL_LAMBDA_FUNCTION_NAME: labelHandler.functionName
      }
    });

    // Grant permissions
    stateTable.grantReadWriteData(oauthHandler);
    sessionTable.grantReadWriteData(oauthHandler);
    verificationTable.grantReadWriteData(oauthHandler);
    labelHandler.grantInvoke(oauthHandler);

    // Create API Gateway
    const api = new apigateway.RestApi(this, 'OAuthApi', {
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: ['*'],
        allowCredentials: true
      },
      deployOptions: {
        stageName: 'prod',
        // dataTrace logged every full request/response body (OAuth codes, tokens) to CloudWatch
        loggingLevel: apigateway.MethodLoggingLevel.ERROR,
        dataTraceEnabled: false,
        // Cap what bots/abuse can run up; real usage is a handful of requests per verification
        throttlingRateLimit: 5,
        throttlingBurstLimit: 10
      }
    });

    // Add Lambda integration with proper request/response mapping
    const integration = new apigateway.LambdaIntegration(oauthHandler, {
      proxy: true,
      integrationResponses: [
        {
          statusCode: '200',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': "'*'",
            'method.response.header.Access-Control-Allow-Headers': "'*'",
            'method.response.header.Access-Control-Allow-Methods': "'*'",
            'method.response.header.Access-Control-Allow-Credentials': "'true'"
          }
        },
        {
          statusCode: '302',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': "'*'",
            'method.response.header.Access-Control-Allow-Headers': "'*'",
            'method.response.header.Access-Control-Allow-Methods': "'*'",
            'method.response.header.Access-Control-Allow-Credentials': "'true'",
            'method.response.header.Location': 'integration.response.header.Location'
          }
        },
        {
          statusCode: '400',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': "'*'",
            'method.response.header.Access-Control-Allow-Headers': "'*'",
            'method.response.header.Access-Control-Allow-Methods': "'*'",
            'method.response.header.Access-Control-Allow-Credentials': "'true'"
          }
        },
        {
          statusCode: '500',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': "'*'",
            'method.response.header.Access-Control-Allow-Headers': "'*'",
            'method.response.header.Access-Control-Allow-Methods': "'*'",
            'method.response.header.Access-Control-Allow-Credentials': "'true'"
          }
        }
      ]
    });
    
    // Add /oauth resource and methods with proper response models
    const oauth = api.root.addResource('oauth');
    const authorize = oauth.addResource('authorize');
    const callback = oauth.addResource('callback');
    
    const methodOptions: apigateway.MethodOptions = {
      methodResponses: [
        {
          statusCode: '200',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': true,
            'method.response.header.Access-Control-Allow-Headers': true,
            'method.response.header.Access-Control-Allow-Methods': true,
            'method.response.header.Access-Control-Allow-Credentials': true
          }
        },
        {
          statusCode: '302',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': true,
            'method.response.header.Access-Control-Allow-Headers': true,
            'method.response.header.Access-Control-Allow-Methods': true,
            'method.response.header.Access-Control-Allow-Credentials': true,
            'method.response.header.Location': true
          }
        },
        {
          statusCode: '400',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': true,
            'method.response.header.Access-Control-Allow-Headers': true,
            'method.response.header.Access-Control-Allow-Methods': true,
            'method.response.header.Access-Control-Allow-Credentials': true
          }
        },
        {
          statusCode: '500',
          responseParameters: {
            'method.response.header.Access-Control-Allow-Origin': true,
            'method.response.header.Access-Control-Allow-Headers': true,
            'method.response.header.Access-Control-Allow-Methods': true,
            'method.response.header.Access-Control-Allow-Credentials': true
          }
        }
      ],
      requestParameters: {
        'method.request.querystring.code': false,
        'method.request.querystring.state': false,
        'method.request.querystring.provider': false
      }
    };
    
    authorize.addMethod('GET', integration, methodOptions);
    authorize.addMethod('POST', integration, methodOptions);
    callback.addMethod('GET', integration, methodOptions);
    callback.addMethod('POST', integration, methodOptions);

    // Add /initiate endpoint
    const initiate = api.root.addResource('initiate');
    initiate.addMethod('GET', integration, methodOptions);
    initiate.addMethod('POST', integration, methodOptions);

    // Add /verification endpoint (read-only view of a verification, gated by its secret)
    const verification = api.root.addResource('verification');
    verification.addMethod('GET', integration, methodOptions);

    // Add /labels endpoint
    const labels = api.root.addResource('labels');
    labels.addMethod('POST', integration, {
      ...methodOptions,
      authorizationType: apigateway.AuthorizationType.NONE
    });

    // Create API key
    const apiKey = new apigateway.ApiKey(this, 'ApiKey', {
      description: 'API key for label operations'
    });

    // Create usage plan
    const usagePlan = new apigateway.UsagePlan(this, 'UsagePlan', {
      name: 'LabelOperationsUsagePlan',
      apiStages: [
        {
          api: api,
          stage: api.deploymentStage
        }
      ]
    });

    // Associate API key with usage plan
    usagePlan.addApiKey(apiKey);
  }
} 