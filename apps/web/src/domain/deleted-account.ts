import * as v from "valibot";

/**
 * `DELETE /api/account` の応答（GLOSSARY「アカウントの削除」、ADR 0037）。消し終えたことだけを伝える。
 * 画面はこれを受けたら、ログアウトと同じくホームに戻ってこの端末の記録を開く
 */
export const DeletedAccountJsonSchema = v.object({ deleted: v.literal(true) });

export type DeletedAccount = v.InferOutput<typeof DeletedAccountJsonSchema>;

/**
 * UserDO がアカウントを削除して同期の WebSocket を閉じるときの閉じるコード（Issue #170）。ふつうの切断
 * （ネットワークが切れた、デプロイで切れた）と分ける。Web はこれで閉じられたら、ログインが続いているかを確かめる
 */
export const ACCOUNT_DELETED_CLOSE_CODE = 4410;
