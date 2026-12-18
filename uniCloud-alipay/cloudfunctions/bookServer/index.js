'use strict';
const db = uniCloud.database();
const dbCmd = db.command;
const collection = db.collection('books');
const favoriteCollection = db.collection('favorites');

// 1. 保留原来的正则作为降级备用
const fallbackCategory = (title) => {
  if (!title) return '其他';
  if (/考研|真题|专业课/.test(title)) return '考研';
  if (/四级|六级|英语|雅思|托福/.test(title)) return '四六级';
  if (/教材|教程|概论|原理|数学|物理|化学|计算机/.test(title)) return '教材';
  return '课外';
};

// 2. 新增：调用 DeepSeek 进行 AI 分类
const getAICategory = async (title) => {
  // 在 uniCloud 云函数环境变量中配置 DEEPSEEK_KEY，不要将 Key 写入源码
  const API_KEY = process.env.DEEPSEEK_KEY || '请替换为你的Key';
  const API_URL = 'https://api.deepseek.com/chat/completions';

  const prompt = `请将以下书名分类到四个类别之一：[教材, 考研, 四六级, 课外]。
分类规则：
1. 只要书名包含大学学科基础名词（如数学、物理、化学、生物学、计算机、经济学、管理学等），或者带有“概论”、“原理”、“教程”、“导论”等字眼，就分为“教材”。
2. 明确带有“考研”、“真题”、“上岸”字眼的分为“考研”。
3. 带有“四级”、“六级”、“雅思”、“托福”的分为“四六级”。
4. 小说、散文、传记、普通科普读物分为“课外”。
书名：《${title}》
要求：只返回类别名称，不要返回任何标点符号或多余解释。`;

  try {
    // 使用 uniCloud 自带的 httpclient 发起请求
    const res = await uniCloud.httpclient.request(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`
      },
      data: {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1 // 让 AI 回答更稳定
      },
      dataType: 'json',
      timeout: 5000 // 设置 5 秒超时，避免云函数卡死
    });

    if (res.status === 200 && res.data.choices) {
      let aiText = res.data.choices[0].message.content.trim();
      // 清理一下 AI 可能带的标点
      aiText = aiText.replace(/[。！，、\n]/g, ''); 
      
      const allowedCategories = ['教材', '考研', '四六级', '课外'];
      if (allowedCategories.includes(aiText)) {
        return aiText;
      }
    }
    return fallbackCategory(title); // 如果 AI 返回了奇怪的东西，用正则兜底
  } catch (e) {
    console.error('AI分类超时或失败，降级为正则:', e.message);
    return fallbackCategory(title); // 如果请求失败（比如断网、超时），用正则兜底
  }
};

exports.main = async (event, context) => {
  const { action, data, id } = event;

  switch (action) {
    case 'list': {
      const { keyword, category, minPrice, maxPrice, sortBy, page, pageSize } = data || {};
      const dbCmd = db.command;

      const conds = [];
      if (keyword) {
        const reg = new RegExp(keyword);
        conds.push(dbCmd.or([{ title: reg }, { author: reg }]));
      }
      if (category) {
        conds.push({ category });
      }
      if (minPrice != null && maxPrice != null) {
        conds.push({ min_price: dbCmd.gte(minPrice).and(dbCmd.lte(maxPrice)) });
      } else if (minPrice != null) {
        conds.push({ min_price: dbCmd.gte(minPrice) });
      } else if (maxPrice != null) {
        conds.push({ min_price: dbCmd.lte(maxPrice) });
      }

      const whereCond = conds.length > 0 ? dbCmd.and(conds) : {};

      const sortMap = {
        price_asc: ['min_price', 'asc'],
        price_desc: ['min_price', 'desc'],
        newest: ['create_date', 'desc']
      };
      const [sortField, sortOrder] = sortMap[sortBy] || sortMap.newest;

      const p = page || 1;
      const ps = pageSize || 10;

      const list = (await collection
        .where(whereCond)
        .orderBy(sortField, sortOrder)
        .skip((p - 1) * ps)
        .limit(ps)
        .get()).data;

      const total = (await collection.where(whereCond).count()).total;

      return {
        code: 0,
        data: { list, total, page: p, pageSize: ps }
      };
    }

    case 'detail':
      return {
        code: 0,
        data: (await collection.doc(id).get()).data[0]
      };

    case 'findOrCreate': {
      const { title, author, isbn } = data;

      let exist = null;
      if (isbn) {
        const r = await collection.where({ isbn }).get();
        if (r.data.length > 0) exist = r.data[0];
      }
      if (!exist) {
        const r = await collection.where({ title, author }).get();
        if (r.data.length > 0) exist = r.data[0];
      }

      if (exist) {
        return { code: 0, data: { book_id: exist._id, isNew: false } };
      }

      // 3. 这里替换成调用 AI
      const categoryResult = await getAICategory(title);
      console.log(`AI分类结果：[${title}] -> [${categoryResult}]`);

      const now = Date.now();
      const res = await collection.add({
        title,
        author: author || '',
        isbn: isbn || 0,
        category: categoryResult, // 存入 AI 或降级后的分类
        min_price: 0,
        offer_count: 0,
        create_date: now
      });

      return { code: 0, data: { book_id: res.id, isNew: true } };
    }

    case 'updateAgg': {
      const { book_id, min_price, offer_count } = data;
      return {
        code: 0,
        data: await collection.doc(book_id).update({ min_price, offer_count })
      };
    }

    case 'toggleFavorite': {
      const { user_id, book_id } = data || {};
      if (!user_id || !book_id) return { code: 1, msg: '请先登录' };
      const book = (await collection.doc(book_id).get()).data[0];
      if (!book) return { code: 1, msg: '书籍不存在' };

      const exist = await favoriteCollection.where({ user_id: user_id, book_id: book_id }).get();
      if (exist.data.length > 0) {
        await favoriteCollection.doc(exist.data[0]._id).remove();
        return { code: 0, data: { favorited: false } };
      }

      await favoriteCollection.add({
        user_id: user_id,
        book_id: book_id,
        create_date: Date.now()
      });
      return { code: 0, data: { favorited: true } };
    }

    case 'isFavorite': {
      const { user_id, book_id } = data || {};
      if (!user_id || !book_id) return { code: 0, data: { favorited: false } };
      const res = await favoriteCollection.where({ user_id: user_id, book_id: book_id }).count();
      return { code: 0, data: { favorited: res.total > 0 } };
    }

    case 'myFavorites': {
      const user_id = (data || {}).user_id;
      if (!user_id) return { code: 0, data: [] };
      const favorites = (await favoriteCollection
        .where({ user_id: user_id })
        .orderBy('create_date', 'desc')
        .get()).data;
      if (favorites.length === 0) return { code: 0, data: [] };

      const bookIds = favorites.map(f => f.book_id);
      const books = (await collection.where({ _id: dbCmd.in(bookIds) }).get()).data;
      const bookMap = {};
      books.forEach(b => { bookMap[b._id] = b; });

      const result = [];
      for (const f of favorites) {
        const book = bookMap[f.book_id];
        if (book) result.push({ ...f, book: book });
      }
      return { code: 0, data: result };
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};