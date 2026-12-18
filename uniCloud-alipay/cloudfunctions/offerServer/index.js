'use strict';
const db = uniCloud.database();
const dbCmd = db.command;
const offerCollection = db.collection('offers');
const bookCollection = db.collection('books');
const favoriteCollection = db.collection('favorites');
const messageCollection = db.collection('messages');
const userCollection = db.collection('users');

const addMessage = async (msg) => {
  if (!msg || !msg.user_id) return;
  try {
    await messageCollection.add({
      user_id: msg.user_id,
      type: msg.type || 'system',
      sub_type: msg.sub_type || '',
      title: msg.title || '',
      content: msg.content || '',
      order_id: '',
      batch_id: '',
      book_id: msg.book_id || '',
      is_read: false,
      create_date: Date.now()
    });
  } catch (e) {
    console.error('写入消息失败', e);
  }
};

// 重新计算某本书的最低价和报价数，返回最新聚合值。
const refreshBookAgg = async (bookId) => {
  const offers = (await offerCollection
    .where({ book_id: bookId, status: '在售' })
    .get()).data;

  if (offers.length === 0) {
    const agg = { min_price: 0, offer_count: 0, cover: '' };
    await bookCollection.doc(bookId).update(agg);
    return agg;
  }

  let lowest = offers[0];
  for (const o of offers) {
    if (o.price < lowest.price) lowest = o;
  }

  const agg = {
    min_price: lowest.price,
    offer_count: offers.length,
    cover: lowest.cover || ''
  };
  await bookCollection.doc(bookId).update(agg);
  return agg;
};

// 收藏了这本书的用户会在报价变化时收到站内消息。
const notifyFavoriteChange = async (bookId, title, oldAgg, newAgg, actorId, reason) => {
  const oldMin = Number(oldAgg && oldAgg.min_price ? oldAgg.min_price : 0);
  const oldCount = Number(oldAgg && oldAgg.offer_count ? oldAgg.offer_count : 0);
  const newMin = Number(newAgg && newAgg.min_price ? newAgg.min_price : 0);
  const newCount = Number(newAgg && newAgg.offer_count ? newAgg.offer_count : 0);

  if (oldMin === newMin && oldCount === newCount) return;

  let favorites = [];
  try {
    favorites = (await favoriteCollection.where({ book_id: bookId }).get()).data;
  } catch (e) {
    return;
  }

  const userIds = [];
  for (const f of favorites) {
    if (f.user_id && f.user_id !== actorId && userIds.indexOf(f.user_id) < 0) {
      userIds.push(f.user_id);
    }
  }
  if (userIds.length === 0) return;

  const bookTitle = title || '这本书';
  let content = '';
  if (newCount === 0) {
    content = '你收藏的书《' + bookTitle + '》目前暂无报价。';
  } else if (reason === 'new') {
    content = '你收藏的书《' + bookTitle + '》有新的报价，共 ' + newCount + ' 个报价，最低价 ¥' + newMin + '。';
  } else if (reason === 'sold') {
    content = '你收藏的书《' + bookTitle + '》有一本已售出，共 ' + newCount + ' 个报价，最低价 ¥' + newMin + '。';
  } else {
    content = '你收藏的书《' + bookTitle + '》报价有变动，共 ' + newCount + ' 个报价，最低价 ¥' + newMin + '。';
  }

  for (const userId of userIds) {
    await addMessage({
      user_id: userId,
      type: 'favorite',
      sub_type: 'price',
      title: '收藏的书籍有报价变动',
      content: content,
      book_id: bookId
    });
  }
};

const attachSellerAvatars = async (offers) => {
  if (!offers || offers.length === 0) return offers;
  const sellerIds = [];
  for (const offer of offers) {
    if (offer.seller_id && sellerIds.indexOf(offer.seller_id) < 0) {
      sellerIds.push(offer.seller_id);
    }
  }
  if (sellerIds.length === 0) return offers;

  const users = (await userCollection
    .where({ _id: dbCmd.in(sellerIds) })
    .get()).data;
  const avatarMap = {};
  for (const user of users) {
    avatarMap[user._id] = user.avatar || '';
  }
  return offers.map(offer => ({
    ...offer,
    seller_avatar: avatarMap[offer.seller_id] || ''
  }));
};

exports.main = async (event, context) => {
  const { action, data, id } = event;
  const payload = data || {};

  switch (action) {
    case 'publish': {
      const now = Date.now();
      const oldBook = (await bookCollection.doc(payload.book_id).get()).data[0] || {};
      await offerCollection.add({
        book_id: payload.book_id,
        seller_id: payload.seller_id,
        seller_name: payload.seller_name,
        price: payload.price,
        condition: payload.condition,
        description: payload.description,
        cover: payload.cover || '',
        status: '在售',
        create_date: now,
        update_date: now
      });
      const newAgg = await refreshBookAgg(payload.book_id);
      try {
        await notifyFavoriteChange(payload.book_id, oldBook.title, oldBook, newAgg, payload.seller_id, 'new');
      } catch (e) {
        console.error('通知收藏用户失败', e);
      }
      return { code: 0, msg: '发布成功' };
    }

    case 'detail': {
      const offer = (await offerCollection.doc(id).get()).data[0];
      if (!offer) return { code: 1, msg: '报价不存在' };
      const book = (await bookCollection.doc(offer.book_id).get()).data[0] || null;
      const list = await attachSellerAvatars([offer]);
      return { code: 0, data: { offer: list[0], book: book } };
    }

    case 'listByBook': {
      const sortBy = payload.sortBy;
      const sortMap = {
        price_asc: ['price', 'asc'],
        price_desc: ['price', 'desc']
      };
      const sortPair = sortMap[sortBy] || sortMap.price_asc;
      const field = sortPair[0];
      const order = sortPair[1];
      const offers = (await offerCollection
        .where({ book_id: id, status: '在售' })
        .orderBy(field, order)
        .orderBy('create_date', 'desc')
        .get()).data;
      return { code: 0, data: await attachSellerAvatars(offers) };
    }

    case 'myOffers': {
      if (!payload.seller_id) return { code: 0, data: [] };
      const offers = (await offerCollection
        .where({ seller_id: payload.seller_id })
        .orderBy('create_date', 'desc')
        .get()).data;

      if (offers.length === 0) return { code: 0, data: [] };

      const bookIds = offers.map(o => o.book_id);
      const books = (await bookCollection
        .where({ _id: dbCmd.in(bookIds) })
        .get()).data;

      const bookMap = {};
      books.forEach(b => { bookMap[b._id] = b; });

      const result = offers.map(o => ({
        ...o,
        book_title: bookMap[o.book_id] ? bookMap[o.book_id].title : '未知书名'
      }));
      return { code: 0, data: result };
    }

    case 'offShelf': {
      const offer = (await offerCollection.doc(id).get()).data[0];
      if (!offer) return { code: 1, msg: '报价不存在' };
      if (offer.seller_id !== payload.operator_id) {
        return { code: 1, msg: '无权操作' };
      }
      if (offer.status !== '在售') return { code: 1, msg: '当前状态不能下架' };

      const oldBook = (await bookCollection.doc(offer.book_id).get()).data[0] || {};
      await offerCollection.doc(id).update({ status: '已下架', update_date: Date.now() });
      const newAgg = await refreshBookAgg(offer.book_id);
      try {
        await notifyFavoriteChange(offer.book_id, oldBook.title, oldBook, newAgg, payload.operator_id, 'removed');
      } catch (e) {
        console.error('通知收藏用户失败', e);
      }
      return { code: 0, msg: '已下架' };
    }

    case 'reOnShelf': {
      const offer = (await offerCollection.doc(id).get()).data[0];
      if (!offer) return { code: 1, msg: '报价不存在' };
      if (offer.seller_id !== payload.operator_id) return { code: 1, msg: '无权操作' };
      if (offer.status !== '已下架') return { code: 1, msg: '当前状态不能重新上架' };

      const oldBook = (await bookCollection.doc(offer.book_id).get()).data[0] || {};
      await offerCollection.doc(id).update({ status: '在售', update_date: Date.now() });
      const newAgg = await refreshBookAgg(offer.book_id);
      try {
        await notifyFavoriteChange(offer.book_id, oldBook.title, oldBook, newAgg, payload.operator_id, 'new');
      } catch (e) {
        console.error('通知收藏用户失败', e);
      }
      return { code: 0, msg: '已重新上架' };
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};
