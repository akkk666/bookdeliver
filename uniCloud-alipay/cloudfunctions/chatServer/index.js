'use strict';
const db = uniCloud.database();
const dbCmd = db.command;
const chatCollection = db.collection('chats');
const offerCollection = db.collection('offers');
const bookCollection = db.collection('books');
const userCollection = db.collection('users');

const userName = (user) => {
  if (!user) return '用户';
  return user.nickname || user.account || '用户';
};

exports.main = async (event, context) => {
  const { action, data } = event;
  const payload = data || {};

  switch (action) {
    case 'send': {
      const sender_id = payload.sender_id;
      const receiver_id = payload.receiver_id;
      const offer_id = payload.offer_id;
      const content = String(payload.content || '').trim();

      if (!sender_id || !receiver_id || !offer_id) {
        return { code: 1, msg: '缺少聊天参数' };
      }
      if (sender_id === receiver_id) {
        return { code: 1, msg: '不能给自己发消息' };
      }
      if (!content) {
        return { code: 1, msg: '请输入消息内容' };
      }
      if (content.length > 500) {
        return { code: 1, msg: '消息内容不能超过 500 字' };
      }

      const sender = (await userCollection.doc(sender_id).get()).data[0];
      const receiver = (await userCollection.doc(receiver_id).get()).data[0];
      if (!sender || !receiver) {
        return { code: 1, msg: '用户不存在' };
      }

      const offer = (await offerCollection.doc(offer_id).get()).data[0];
      if (!offer) {
        return { code: 1, msg: '报价不存在' };
      }

      const addRes = await chatCollection.add({
        sender_id: sender_id,
        receiver_id: receiver_id,
        sender_name: userName(sender),
        receiver_name: userName(receiver),
        offer_id: offer_id,
        book_id: offer.book_id,
        content: content,
        is_read: false,
        create_date: Date.now()
      });
      return { code: 0, msg: '发送成功', data: { chat_id: addRes.id } };
    }

    case 'conversation': {
      const user_id = payload.user_id;
      const peer_id = payload.peer_id;
      const offer_id = payload.offer_id;
      if (!user_id || !peer_id || !offer_id) {
        return { code: 1, msg: '缺少聊天参数' };
      }

      const whereCond = dbCmd.and([
        { offer_id: offer_id },
        dbCmd.or([
          { sender_id: user_id, receiver_id: peer_id },
          { sender_id: peer_id, receiver_id: user_id }
        ])
      ]);

      const messages = (await chatCollection
        .where(whereCond)
        .orderBy('create_date', 'asc')
        .get()).data;

      try {
        await chatCollection.where({
          offer_id: offer_id,
          sender_id: peer_id,
          receiver_id: user_id,
          is_read: false
        }).update({ is_read: true });
      } catch (e) {
        console.error('标记私信已读失败', e);
      }

      const offer = (await offerCollection.doc(offer_id).get()).data[0] || null;
      let book = null;
      if (offer && offer.book_id) {
        book = (await bookCollection.doc(offer.book_id).get()).data[0] || null;
      }
      const peer = (await userCollection.doc(peer_id).get()).data[0] || null;

      return {
        code: 0,
        data: {
          messages: messages,
          offer: offer,
          book: book,
          peer: peer ? { _id: peer._id, nickname: userName(peer), account: peer.account || '', avatar: peer.avatar || '' } : null
        }
      };
    }

    case 'conversations': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 0, data: [] };

      const chats = (await chatCollection
        .where(dbCmd.or([
          { sender_id: user_id },
          { receiver_id: user_id }
        ]))
        .orderBy('create_date', 'desc')
        .limit(300)
        .get()).data;
      if (chats.length === 0) return { code: 0, data: [] };

      const convMap = {};
      const offerIds = [];
      const otherIds = [];
      for (const chat of chats) {
        const otherId = chat.sender_id === user_id ? chat.receiver_id : chat.sender_id;
        const otherName = chat.sender_id === user_id ? chat.receiver_name : chat.sender_name;
        const key = chat.offer_id + '|' + otherId;
        if (!convMap[key]) {
          convMap[key] = {
            offer_id: chat.offer_id,
            other_user_id: otherId,
            other_user_name: otherName || '用户',
            last_message: chat.content,
            last_time: chat.create_date,
            unread: 0
          };
          if (offerIds.indexOf(chat.offer_id) < 0) offerIds.push(chat.offer_id);
          if (otherId && otherIds.indexOf(otherId) < 0) otherIds.push(otherId);
        }
        if (chat.receiver_id === user_id && chat.is_read === false) {
          convMap[key].unread++;
        }
      }

      const offers = (await offerCollection
        .where({ _id: dbCmd.in(offerIds) })
        .get()).data;
      const offerMap = {};
      for (const offer of offers) offerMap[offer._id] = offer;

      const bookIds = [];
      for (const offer of offers) {
        if (offer.book_id && bookIds.indexOf(offer.book_id) < 0) bookIds.push(offer.book_id);
      }
      const books = (await bookCollection
        .where({ _id: dbCmd.in(bookIds) })
        .get()).data;
      const bookMap = {};
      for (const book of books) bookMap[book._id] = book;

      const userMap = {};
      if (otherIds.length > 0) {
        const users = (await userCollection
          .where({ _id: dbCmd.in(otherIds) })
          .get()).data;
        for (const user of users) userMap[user._id] = user.avatar || '';
      }

      const list = [];
      for (const key in convMap) {
        const conv = convMap[key];
        const offer = offerMap[conv.offer_id];
        const book = offer ? bookMap[offer.book_id] : null;
        conv.book_id = offer ? offer.book_id : '';
        conv.book_title = book ? book.title : '书籍信息已失效';
        conv.price = offer ? offer.price : 0;
        conv.cover = offer ? (offer.cover || '') : '';
        conv.other_user_avatar = userMap[conv.other_user_id] || '';
        list.push(conv);
      }
      list.sort((a, b) => (b.last_time || 0) - (a.last_time || 0));
      return { code: 0, data: list };
    }

    case 'unreadCount': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 0, data: { count: 0 } };
      try {
        const res = await chatCollection.where({
          receiver_id: user_id,
          is_read: false
        }).count();
        return { code: 0, data: { count: res.total } };
      } catch (e) {
        console.error('统计私信未读失败', e);
        return { code: 0, data: { count: 0 } };
      }
    }

    case 'markAllRead': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 0, msg: '已读' };
      try {
        await chatCollection.where({
          receiver_id: user_id,
          is_read: false
        }).update({ is_read: true });
      } catch (e) {
        console.error('私信全部已读失败', e);
      }
      return { code: 0, msg: '全部已读' };
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};
