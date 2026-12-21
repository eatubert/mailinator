// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./.sst/platform/config.d.ts" />

const RUNTIME = "nodejs24.x";

export default $config({
  app(input) {
    return {
      name: "mailinator",
      removal: input?.stage === "production" ? "retain" : "remove",
      protect: ["production"].includes(input?.stage),
      home: "aws",
    };
  },
  async run() {
    const { config } = await import("dotenv");
    config();

    const DOMAIN_NAME = process.env.DOMAIN_NAME;
    if (!DOMAIN_NAME) {
      throw new Error("DOMAIN_NAME environment variable is not set");
    }
    console.log(`Using DOMAIN_NAME: ${DOMAIN_NAME}`);

    // Default to 1 day if not set
    const S3_DAYS_TO_LIVE = process.env.S3_DAYS_TO_LIVE
      ? parseInt(process.env.S3_DAYS_TO_LIVE)
      : 1;
    if (isNaN(S3_DAYS_TO_LIVE) || S3_DAYS_TO_LIVE < 1) {
      throw new Error("S3_DAYS_TO_LIVE must be a positive integer");
    }

    const domain =
      $app.stage == "production" ? DOMAIN_NAME : `${$app.stage}.${DOMAIN_NAME}`;

    const resourceName = "mailcheff-emails";

    $transform(sst.aws.Function, (args) => {
      args.runtime = RUNTIME;
    });

    const mailBucket =
      $app.stage === "production"
        ? new sst.aws.Bucket("MailBucket", {
            policy: [
              {
                actions: ["s3:PutObject"],
                principals: [
                  { type: "service", identifiers: ["ses.amazonaws.com"] },
                ],
              },
            ],
            transform: {
              bucket: {
                bucketPrefix: undefined,
                bucket: resourceName,
              },
            },
          })
        : sst.aws.Bucket.get("MailBucket", resourceName);

    const mailTable =
      $app.stage === "production"
        ? new sst.aws.Dynamo("MailTable", {
            fields: {
              destination: "string",
              timestamp: "string",
            },
            primaryIndex: { hashKey: "destination", rangeKey: "timestamp" },
            ttl: "expiresAt",
            transform: {
              table: {
                name: "mailcheff-emails",
              },
            },
          })
        : sst.aws.Dynamo.get("MailTable", "mailcheff-emails");

    if ($app.stage === "production") {
      // Add lifecycle rule to delete objects after 1 day
      new aws.s3.BucketLifecycleConfiguration("MailBucketLifecycle", {
        bucket: mailBucket.name,
        rules: [
          {
            id: "delete-objects-after-days",
            status: "Enabled",
            expiration: {
              days: S3_DAYS_TO_LIVE,
            },
          },
        ],
      });

      new sst.aws.Email("Email", {
        sender: domain,
        dmarc: "v=DMARC1; p=reject; adkim=s; aspf=s;",
      });

      // Add MX record for inbound email
      const hostedZone = aws.route53.getZoneOutput({
        name: `${DOMAIN_NAME}.`,
      });

      const region = aws.getRegionOutput().region;

      new aws.route53.Record("MxRecord", {
        zoneId: hostedZone.zoneId,
        name: domain,
        type: "MX",
        ttl: 300,
        records: [$interpolate`10 inbound-smtp.${region}.amazonaws.com`],
      });

      // Lambda function to process incoming emails
      const emailProcessor = new sst.aws.Function("EmailProcessor", {
        handler: "src/email-processor.handler",
        link: [mailBucket, mailTable],
        environment: {
          DOMAIN_NAME: domain,
          DYNAMO_HOURS_TO_LIVE: process.env.DYNAMO_HOURS_TO_LIVE || "",
        },
      });

      // Grant SES permission to invoke the Lambda
      new aws.lambda.Permission("SesInvokeLambda", {
        action: "lambda:InvokeFunction",
        function: emailProcessor.arn,
        principal: "ses.amazonaws.com",
      });

      // Create SES Receipt Rule Set
      const ruleSet = new aws.ses.ReceiptRuleSet("MailReceiptRuleSet", {
        ruleSetName: `mailinator-${$app.stage}`,
      });

      // Activate the rule set
      new aws.ses.ActiveReceiptRuleSet("ActiveRuleSet", {
        ruleSetName: ruleSet.ruleSetName,
      });

      // Create Receipt Rule to store in S3 then trigger Lambda
      new aws.ses.ReceiptRule("IncomingEmailRule", {
        ruleSetName: ruleSet.ruleSetName,
        recipients: [domain],
        enabled: true,
        scanEnabled: true,
        s3Actions: [
          {
            bucketName: mailBucket.name,
            objectKeyPrefix: "raw-emails/",
            position: 1,
          },
        ],
        lambdaActions: [
          {
            functionArn: emailProcessor.arn,
            invocationType: "Event",
            position: 2,
          },
        ],
        stopActions: [
          {
            scope: "RuleSet",
            position: 3,
          },
        ],
      });
    }

    // WAF for the CloudFront distribution. Rules live in waf.config.ts.
    const webAcl = $dev
      ? undefined
      : (await import("./waf.config")).createWebAcl();

    // SST requests an RSA 2048 certificate for the custom domain and has no option
    // for the key type. ECDSA P-384 is the strongest key CloudFront accepts.
    // Changing the key algorithm replaces the certificate (the new one is created,
    // validated and attached before the old one is deleted).
    $transform(aws.acm.Certificate, (args) => {
      args!.keyAlgorithm = "EC_secp384r1";
    });

    // HSTS on every CloudFront response, including the static files served from
    // S3. Not created in sst dev, which has no distribution.
    const hstsPolicy = $dev
      ? undefined
      : new aws.cloudfront.ResponseHeadersPolicy("MailinatorHsts", {
          comment: `HSTS for mailinator ${$app.stage}`,
          securityHeadersConfig: {
            strictTransportSecurity: {
              accessControlMaxAgeSec: 63072000, // 2 years
              includeSubdomains: true,
              override: true,
            },
          },
        });

    // CloudFront access logs. They hold viewer IPs and the mailbox names searched
    // (personal data), so they expire. Not created in sst dev, which has no
    // distribution.
    const cloudfrontLogsBucket = $dev
      ? undefined
      : new sst.aws.Bucket("CloudFrontLogs", {
          lifecycle: [{ id: "expire-access-logs", expiresIn: "100 days" }],
        });

    // CloudFront standard logging writes through bucket ACLs, which S3 disables
    // by default
    const cloudfrontLogsBucketAcl = cloudfrontLogsBucket
      ? new aws.s3.BucketAclV2(
          "CloudFrontLogsBucketAcl",
          {
            bucket: cloudfrontLogsBucket.name,
            acl: "log-delivery-write",
          },
          {
            dependsOn: [
              new aws.s3.BucketOwnershipControls(
                "CloudFrontLogsBucketOwnershipControls",
                {
                  bucket: cloudfrontLogsBucket.name,
                  rule: { objectOwnership: "BucketOwnerPreferred" },
                },
              ),
            ],
          },
        )
      : undefined;

    new sst.aws.Nextjs("Mailinator", {
      // SST 4.17.2 defaults to OpenNext 3.9.14, which can't bundle Next.js 16.5
      // (unresolved @next/safe-image-optimization-* packages). Remove this when
      // SST's default is 4.3.1 or later.
      openNextVersion: "4.3.1",
      domain,
      link: [mailBucket, mailTable],
      transform: {
        cdn: (args) => {
          if (!webAcl) return;
          args.transform = {
            ...args.transform,
            distribution: (distArgs) => {
              distArgs.webAclId = webAcl.arn;
              // SST leaves the default, HTTP/2 only
              distArgs.httpVersion = "http2and3";
              // SST sets TLSv1.2_2021. Accept only TLS 1.3: there is no need to
              // support clients without it (e.g. Windows 7, IE 11).
              distArgs.viewerCertificate = $util
                .output(distArgs.viewerCertificate)
                .apply((cert) =>
                  cert.acmCertificateArn
                    ? { ...cert, minimumProtocolVersion: "TLSv1.3_2025" }
                    : cert,
                );
              distArgs.defaultCacheBehavior = $util
                .output(distArgs.defaultCacheBehavior)
                .apply((behavior) => ({
                  ...behavior,
                  responseHeadersPolicyId: hstsPolicy?.id,
                }));
              if (cloudfrontLogsBucket) {
                distArgs.loggingConfig = {
                  bucket: cloudfrontLogsBucket.domain,
                  includeCookies: false,
                  prefix: "cloudfront-logs/",
                };
              }
            },
          };
        },
      },
    }, {
      // CloudFront rejects a log bucket that doesn't have ACLs enabled yet
      dependsOn: cloudfrontLogsBucketAcl ? [cloudfrontLogsBucketAcl] : [],
    });
  },
});
