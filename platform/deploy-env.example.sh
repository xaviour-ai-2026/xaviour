# Deploy inputs for the two CDK apps (platform/ and infra/): the public twin of the operator's private
# deploy-env.sh. Account-specific ids never live in the CDK source; they arrive as environment variables.
# Copy this file to deploy-env.sh, fill in YOUR ids, and `source` it before `npx cdk synth|diff|deploy`.
# Every value below is a placeholder: nothing here identifies a real account.
# AZ order must match the subnet order: first availability zone, then the second.
export AWS_PROFILE=your-profile
export AWS_REGION=eu-west-1
export XAVIOUR_ACCOUNT_ID=123456789012
export XAVIOUR_VPC_ID=vpc-EXAMPLE
export XAVIOUR_VPC_CIDR=172.31.0.0/16
export XAVIOUR_PUBLIC_SUBNET_IDS=subnet-EXAMPLE-A,subnet-EXAMPLE-B
export XAVIOUR_DATA_SUBNET_IDS=subnet-EXAMPLE-DATA-A,subnet-EXAMPLE-DATA-B
export XAVIOUR_ALB_SECURITY_GROUP_ID=sg-EXAMPLE
# CloudFormation creates the resources AS the CDK bootstrap execution role, so that role is the principal
# the KMS key policies and secret resource policies must name.
export XAVIOUR_DEPLOYMENT_PRINCIPAL_ARN=arn:aws:iam::ACCOUNT_ID:role/cdk-EXAMPLE-cfn-exec-role

# App routing: the EXISTING load balancer and DNS zone the app attaches to.
export XAVIOUR_ALB_ARN=arn:aws:elasticloadbalancing:eu-west-1:ACCOUNT_ID:loadbalancer/app/NAME/ID
export XAVIOUR_ALB_DNS_NAME=NAME-000000000.eu-west-1.elb.amazonaws.com
export XAVIOUR_ALB_CANONICAL_ZONE_ID=ZEXAMPLEALBZONE
export XAVIOUR_ALB_HTTPS_LISTENER_ARN=arn:aws:elasticloadbalancing:eu-west-1:ACCOUNT_ID:listener/app/NAME/ID/ID
export XAVIOUR_HOSTED_ZONE_ID=ZEXAMPLEHOSTEDZONE
export XAVIOUR_ZONE_NAME=example.com
# XAVIOUR_IMAGE_TAG: set per release to the pushed image DIGEST (sha256:…).

# infra/ only (infra/lib/deploy-inputs.ts): its VPC import lists THREE public subnets (zones a, b, c),
# and one optional mailbox that exists as its own SES address identity.
export XAVIOUR_INFRA_PUBLIC_SUBNET_IDS=subnet-EXAMPLE-A,subnet-EXAMPLE-B,subnet-EXAMPLE-C
# export XAVIOUR_SES_ADDRESS_IDENTITY=someone@example.com
