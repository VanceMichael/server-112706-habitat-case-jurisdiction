# 跨网格生态巡查的责任移交与限时复查

三个生效期的流域网格归属、巡查材料和现场复查记录为虚构。 资料入口按来源与原编号读取记录，保留发布方字段和缺值。

运行需要 Node.js 22.23.4，无第三方依赖。使用 `npm test` 检查资料可读性和编号索引。

```sh
npm run source
npm run source -- '网格归属'
npm run source -- '网格归属' 'M26-H1'
```

原始资料位于 `data/watershed-log.json`。其中 `sets` 按来源分类，`id` 是该来源的资料编号，`facts` 是发送方实际提供的内容。同一业务对象可以对应多条原始资料。字段语义见[资料约定](docs/sources.md)。
