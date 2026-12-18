'use strict';
const db = uniCloud.database();
const messageCollection = db.collection('messages');
const chatCollection = db.collection('chats');

// 消息页和首页在读取消息前，先让订单服务处理一次超时订单，
// 这样超时失效、退款提醒能够及时出现在消息里。
const ensureOrdersExpired = async () => {
  try {
    await uniCloud.callFunction({
      name: 'orderServer',
      data: { action: 'expire' }
    });
  } catch (e) {
    console.error('触发订单超时检查失败', e);
  }
};

exports.main = async (event, context) => {
  const { action, data } = event;
  const payload = data || {};

  switch (action) {
    case 'list': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 1, msg: '请先登录' };
      await ensureOrdersExpired();
      try {
        const list = (await messageCollection
          .where({ user_id: user_id })
          .orderBy('create_date', 'desc')
          .limit(100)
          .get()).data;
        return { code: 0, data: list };
      } catch (e) {
        console.error('读取消息失败', e);
        return { code: 0, data: [] };
      }
    }

    case 'unreadCount': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 0, data: { count: 0 } };
      await ensureOrdersExpired();
      let count = 0;
      try {
        const res = await messageCollection.where({
          user_id: user_id,
          is_read: false
        }).count();
        count += res.total;
      } catch (e) {
        console.error('统计未读消息失败', e);
      }
      try {
        const chatRes = await chatCollection.where({
          receiver_id: user_id,
          is_read: false
        }).count();
        count += chatRes.total;
      } catch (e) {
        console.error('统计未读私信失败', e);
      }
      return { code: 0, data: { count: count } };
    }

    case 'markRead': {
      const user_id = payload.user_id;
      const message_id = payload.message_id;
      if (!user_id || !message_id) return { code: 1, msg: '参数不完整' };
      try {
        await messageCollection.where({
          _id: message_id,
          user_id: user_id
        }).update({ is_read: true });
        return { code: 0, msg: '已读' };
      } catch (e) {
        console.error('标记消息已读失败', e);
        return { code: 0, msg: '已读' };
      }
    }

    case 'markAllRead': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 1, msg: '请先登录' };
      try {
        await messageCollection.where({
          user_id: user_id,
          is_read: false
        }).update({ is_read: true });
        return { code: 0, msg: '全部已读' };
      } catch (e) {
        console.error('全部标记已读失败', e);
        return { code: 0, msg: '全部已读' };
      }
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};
