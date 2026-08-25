# Packing Slip SKU Enlarger — Plain Node / Render

这版不再使用 Next.js。

原因：此前 Render 上的错误来自 Next.js server bundling 对 pdfjs-dist 的兼容问题。
这版直接使用 Express + Node.js，在运行时从 node_modules 加载 pdfjs-dist，
不会经过 Next.js/Webpack/Turbopack 打包。

## 部署方式

建议新建一个 GitHub 仓库，或者把当前仓库根目录清空后上传本项目内容：

- public/
- server.mjs
- package.json
- render.yaml

Render:
1. New → Blueprint
2. 选择这个 GitHub repo
3. Blueprint Path 留空（render.yaml 在仓库根目录）
4. Apply

## 功能
- 上传 PDF 或粘贴公开 PDF 直链
- Shipping Label 不修改
- Packing Slip 空白处显示 25pt Bold SKU / SKU ID
- 最多 5 行
