# -# 书递——校园二手书交易平台

基于 uni-app x + uniCloud 的校园二手书交易系统，数据库原理课程设计作品。

## 功能
- 用户注册/登录（SHA-256 加盐哈希）
- 书目发布与多卖家报价（去重 + 自动分类）
- 首页多条件查询、排序、分页
- 订单流程（下单 → 确认 → 收货 → 完成，事务保障）
- 我的发布 / 我的订单 / 个人主页
- 图片上传（云存储 + 临时链接转换）
- AI 辅助分类（大模型 + 正则降级容错）

## 技术栈
- 前端：uni-app x / UVue
- 后端：uniCloud 云函数
- 数据库：uniCloud 云数据库（文档型）
- 云存储：uniCloud 云存储
- AI：DeepSeek API

## 数据库设计
- `users` 用户表
- `books` 书目表
- `offers` 报价表
- `orders` 订单表

## 本地运行
1. HBuilder X 打开项目
2. 关联 uniCloud 服务空间
3. 上传 `cloudfunctions` 与 `database` 下的 Schema
4. 运行到浏览器

## 配置说明
云函数中的 AI Key 请通过环境变量 `DEEPSEEK_KEY` 配置，不要硬编码。
