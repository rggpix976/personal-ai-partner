# パーソナルAIパートナー 新版（先行試作）
Googleログイン → 許可した端末にテスト通知 → タップで本人のチャットに戻る、だけを先に通す。現行Apps Script、ntfy、天気、AI生成、会話データ移行には触れない。テスト文は固定。未登録アカウントからの実行を許可しない。

## ローカル
Node 22以上。npm install、npm run build、npm test。npm run preview を実行すると 127.0.0.1:4924 でモバイル向け画面を確認できる。Firebase未設定時はログインを見せるが無効であり、本物の通知は送らない。Firebase CLI と Java がある場合は npm run test:rules。

## 別プロジェクトに用意するもの
1. 現行とは別のFirebase試験プロジェクト。Google認証を有効化し、Hostingドメインを許可。Firestoreは本番モード。試験者の最初のGoogle認証で生じた UID にのみ、管理者が pilotUsers/{uid} を作る。許可リストを入れない限りチャット、送信とも利用不可。
2. Webアプリを登録し、Firebase Cloud MessagingのWeb Push公開鍵を生成。public/firebase-config.example.js を public/firebase-config.js にコピーしてWeb SDK設定と公開VAPID鍵を入れる。このファイルはGit対象外。秘密鍵、サービスアカウントJSON、通知トークンを入れない。Googleログインのリダイレクトが必要なら同一オリジン用のFirebaseガイドに沿って設定する。
3. npm run build。Cloud Functionsを使うには利用者ではなく管理者側の課金設定が必要。未承認なら課金開始・Functionsの実デプロイは保留。実デプロイ時は必ず --project で専用の試験プロジェクトを明示。firebase deploy --only hosting,firestore:rules,functions --project PILOT_ID。
4. Android実機で、Googleログイン、許可、テスト送信、バックグラウンドと通知タップ、他アカウントからのアクセス不可、通知オフを確認。iOSはホーム画面から起動した状態で別途確認。端末での到着を未検証の段階で「通知が使える」と案内しない。

## データ境界
Cloud Functions が Google認証とpilot許可を検査し、認証UIDから保存先を決定。クライアントは対象ユーザー指定不可。端末トークンはサーバーのみ読み書き。通知には固定文以外の個人情報や会話本文を出さず、ペイロードは端末紐付けと自分のメッセージを開くためのランダムIDのみ。ログアウト時はローカルの表示を先に無効化し、旧アカウントの通知を表示しない。試験送信は自分の端末のみ、1分1通、UTC日ごとに最大10通。


## No-billing operator pilot
Set deliveryMode to operator in the local Firebase configuration. Deploy only Hosting and Firestore rules to a dedicated Spark test project. The signed-in tester must be on the pilot allowlist before enrolling a device; the browser can write its own enrollment but cannot read registration tokens. From a trusted Google Cloud Shell, set PARTNER_PILOT_PROJECT to the dedicated test project ID. Run node operator-push.mjs devices <uid> to list device IDs only, then node operator-push.mjs send <uid> <device-id> to send one fixed notification. Never deploy this operator script as a public web asset. This flow does not run on a schedule.
