# Wasm モジュールの例

ABI は [docs/wasm.md](../../docs/wasm.md) にあります。

| 例 | 内容 | ビルド |
|---|---|---|
| [go](go) | `/hello`: サーバー名と実行した人を返す | `GOOS=wasip1 GOARCH=wasm go build -o hello.wasm .` |

できた `.wasm` をBotへのメッセージに添付し、会話で「hello を /hello コマンドにして。返事だけで変更はなし」のように頼みます。
