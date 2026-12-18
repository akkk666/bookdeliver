'use strict';
const crypto = require('crypto');
const db = uniCloud.database();
const collection = db.collection('users');

const SALT = 'book_trade_2026';
const hashPwd = (pwd) => crypto.createHash('sha256').update(pwd + SALT).digest('hex');

const safeUser = (u) => {
  if (!u) return null;
  const rest = { ...u };
  delete rest.password;
  return rest;
};

exports.main = async (event, context) => {
  const { action, data, id } = event;

  switch (action) {
    case 'register': {
      const account = data.account;
      const password = data.password;
      const nickname = data.nickname;
      const gender = data.gender;
      const phone = data.phone;
      const student_id = data.student_id;

      if (!account || !password) {
        return { code: 1, msg: '账号和密码必填' };
      }
      if (password.length < 6) {
        return { code: 1, msg: '密码至少6位' };
      }

      const exist = await collection.where({ account: account }).get();
      if (exist.data.length > 0) {
        return { code: 1, msg: '该账号已注册' };
      }

      const res = await collection.add({
        account: account,
        password: hashPwd(password),
        nickname: nickname || account,
        gender: gender || '保密',
        phone: phone || '',
        student_id: student_id || '',
        avatar: '',
        role: 'both',
        create_date: Date.now()
      });

      return { code: 0, data: { user_id: res.id } };
    }

    case 'login': {
      const account = data.account;
      const password = data.password;

      if (!account || !password) {
        return { code: 1, msg: '账号和密码必填' };
      }

      const res = await collection.where({ account: account }).get();
      if (res.data.length === 0) {
        return { code: 1, msg: '账号不存在' };
      }

      const user = res.data[0];
      if (user.password !== hashPwd(password)) {
        return { code: 1, msg: '密码错误' };
      }

      return { code: 0, data: safeUser(user) };
    }

    case 'update': {
      const patchData = data || {};
      const oldUser = (await collection.doc(id).get()).data[0] || null;
      const patch = {};
      if (patchData.nickname !== undefined) patch.nickname = patchData.nickname;
      if (patchData.gender !== undefined) patch.gender = patchData.gender;
      if (patchData.avatar !== undefined) patch.avatar = patchData.avatar;

      await collection.doc(id).update(patch);

      const oldAvatar = oldUser ? (oldUser.avatar || '') : '';
      const newAvatar = patchData.avatar !== undefined ? patchData.avatar : oldAvatar;
      if (oldAvatar && oldAvatar !== newAvatar &&
        oldAvatar.indexOf('cloud://') === 0 &&
        oldAvatar.indexOf('/avatars/') > -1 &&
        typeof uniCloud.deleteFile === 'function') {
        try {
          await uniCloud.deleteFile({ fileList: [oldAvatar] });
        } catch (e) {
          console.error('删除旧头像失败', e);
        }
      }

      return { code: 0, msg: '更新成功' };
    }

    case 'getInfo': {
      const user = (await collection.doc(id).get()).data[0];
      return { code: 0, data: safeUser(user) };
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};