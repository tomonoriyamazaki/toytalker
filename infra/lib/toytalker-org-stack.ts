import * as cdk from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cloudtrail from "aws-cdk-lib/aws-cloudtrail";
import { Construct } from "constructs";

/** 組織トレイルの保管先。ToyTalkerStack がこの名前で参照して、削除の通知を付ける（ロードマップ54） */
export const CLOUDTRAIL_BUCKET_NAME = "toytalker-cloudtrail-org";

/** ログを消せない期間 = 残す期間。相場の1年（PCI DSS・NISC・JPCERT/CC）。バケットが組織で1つなので全アカウント共通 */
const LOG_RETENTION = cdk.Duration.days(365);

export interface ToyTalkerOrgStackProps extends cdk.StackProps {
  /** Organizations の組織ID（`o-…`）。組織トレイルのバケットポリシーに使う */
  readonly organizationId: string;
}

/**
 * 環境（rnd / stg / prd）に属さず、組織全体で1つだけ持つ資源。管理アカウントにだけ出す。
 *
 * - CloudTrail 組織トレイル: 全アカウント・全リージョンの管理イベント（誰がいつ何を変えたか）を
 *   S3 に残す。アカウントが増えても自動で対象になる。管理イベントの1本目は無料、S3は年に数百MB。
 * - 保管先の守りは Object Lock（ロードマップ54、2026-12-02）。ファイルは小さいが1日 約2,000個増える（ログ検証のダイジェストが
 *   アカウント × 17リージョン × 24時間）。AWS Backup は毎日全オブジェクトの ACL とタグを読むので、個数に比例して S3 の
 *   リクエスト料金が増え続けた（2026-11 に月 $1.9、保持期限なしで右肩上がり）。書いたら変えないログには Object Lock が合う。
 *   - 既定の保持は新しく書かれるファイルにだけ付く。期間中はその版を消せない（ガバナンスは `s3:BypassGovernanceRetention` で外せる。
 *     動きを確かめたらコンプライアンスへ上げる。コンプライアンスは root でも外せず、短くもできない）
 *   - Object Lock は一度有効にすると無効にできず、バージョニングも止められない
 *   - 削除マーカーと上書き（新しい版）は Object Lock では防げない。元の版は残るので戻せる。削除は ToyTalkerStack の
 *     EventBridge ルールがメールする（そのためにバケットの EventBridge 通知を有効にする）。上書きはログ検証で分かる
 *   - 期限を過ぎたファイルはライフサイクルで消す。ロック中の版はライフサイクルでも消せないので、1日遅らせて確実に切れた後にする
 *
 * 事前に Organizations の信頼されたアクセス `cloudtrail.amazonaws.com` を有効にしておくこと
 * （`aws organizations enable-aws-service-access --service-principal cloudtrail.amazonaws.com`）。
 * 2026-10-25 セキュリティ見直しで追加。経緯は docs/security-review-2026-10-25.md。
 */
export class ToyTalkerOrgStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ToyTalkerOrgStackProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add("project", "toytalker");
    cdk.Tags.of(this).add("environment", "org");

    const bucket = new s3.Bucket(this, "CloudTrailBucket", {
      bucketName: CLOUDTRAIL_BUCKET_NAME,
      versioned: true, // Object Lock の前提
      objectLockEnabled: true,
      objectLockDefaultRetention: s3.ObjectLockRetention.governance(LOG_RETENTION),
      lifecycleRules: [{
        id: "expire-after-retention",
        expiration: LOG_RETENTION.plus(cdk.Duration.days(1)), // 今の版に削除マーカーを付ける
        noncurrentVersionExpiration: cdk.Duration.days(1), // 古くなった版を消す。残った削除マーカーは S3 が片付ける
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
      }],
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 削除を EventBridge へ流す（受けるルールは ToyTalkerStack）。L2 の eventBridgeEnabled は custom resource の Lambda を足すので使わない
    (bucket.node.defaultChild as s3.CfnBucket).notificationConfiguration = {
      eventBridgeConfiguration: { eventBridgeEnabled: true },
    };

    new cloudtrail.Trail(this, "OrgTrail", {
      trailName: "toytalker-org",
      bucket,
      isOrganizationTrail: true,
      orgId: props.organizationId,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      managementEvents: cloudtrail.ReadWriteType.ALL,
      sendToCloudWatchLogs: false,
    });

    // cdk-nag（--context nag=true）。理由は docs/security-review-2026-10-25.md
    cdk.Validations.of(this).acknowledge({
      id: "AwsSolutions-S1",
      reason: "CloudTrail の保管先。非公開で、書くのは CloudTrail だけ。アクセスログ用バケットは増やさない",
    });
  }
}
