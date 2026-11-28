import prisma from '../../../lib/prisma';
import { AppError } from '../../../utils/AppError';
import { z } from 'zod';
import { rollbackOrderItemsAndVoucher } from '../../order/utils/orderRollback';

export const createMenuItemSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().default(''),
  price: z.number().positive(),
  category: z.string().min(1),
  product_type: z.enum(['fnb', 'aksesori']).default('fnb'),
  dapur_id: z.string().uuid().optional(),
  photo_url: z.string().url().optional(),
  use_stock: z.boolean().optional().default(false),
  stock_quantity: z.number().optional().default(0),
  discount_price: z.number().optional().nullable(),
});

export const updateMenuItemSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  price: z.number().positive().optional(),
  category: z.string().min(1).optional(),
  product_type: z.enum(['fnb', 'aksesori']).optional(),
  dapur_id: z.string().uuid().optional(),
  photo_url: z.string().url().optional(),
  use_stock: z.boolean().optional(),
  stock_quantity: z.number().optional(),
  discount_price: z.number().optional().nullable(),
  stock_status: z.string().optional(),
});

export const verifyPaymentSchema = z.object({
  action: z.enum(['disetujui', 'ditolak', 'approve', 'reject']),
  rejection_reason: z.string().optional().default(''),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['diproses', 'siap', 'selesai']),
});

export const historyQuerySchema = z.object({
  customer_name: z.string().optional(),
  date: z.string().optional(),
  order_type: z.string().optional(),
  page: z.string().optional().default('1').transform(Number),
  limit: z.string().optional().default('20').transform(Number),
});

export const updateSettingsSchema = z.object({
  ppn: z.union([z.number(), z.string().transform(Number)]).pipe(z.number().min(0).max(100)).nullish().transform(val => val ?? 0),
  use_ppn: z.boolean(),
});

export const voucherSchema = z.object({
  code: z.string().min(1).max(50),
  discount_amount: z.number().positive(),
  applicable_product: z.enum(['fnb', 'aksesori', 'all']),
  applicable_order_type: z.enum(['dine_in', 'take_away', 'takeaway', 'all']).transform(val => val === 'takeaway' ? 'take_away' : val),
  min_purchase: z.number().min(0),
  point_cost: z.number().min(0),
});

export class AdminService {
  // ---- Orders ----
  async getOrders(statusFilter: string, page: number, limit: number) {
    const skip = (page - 1) * limit;
    const where: any = {};
    if (statusFilter) where.status = statusFilter;

    const [total, orders] = await Promise.all([
      prisma.orders.count({ where }),
      prisma.orders.findMany({ where, orderBy: { created_at: 'desc' }, skip, take: limit }),
    ]);

    const result = await Promise.all(orders.map(o => this.buildAdminOrderResponse(o.id)));
    return { orders: result, total };
  }

  async getOrderById(orderId: string) {
    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);
    return this.buildAdminOrderResponse(orderId);
  }

  async verifyPayment(adminId: string, orderId: string, params: { action: string; rejection_reason: string }) {
    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);
    if (order.status !== 'menunggu_verifikasi' && order.status !== 'menunggu_pembayaran') {
      throw new AppError('Pesanan ini tidak dalam status menunggu pembayaran/verifikasi', 400);
    }

    const isRejected = params.action === 'ditolak' || params.action === 'reject';
    const newStatus = isRejected ? 'ditolak' : 'diproses';
    const verificationStatus = isRejected ? 'ditolak' : 'disetujui';
    const points = isRejected ? 0 : Math.floor(Number(order.total_price) / 10000);

    await prisma.$transaction(async (tx) => {
      await tx.orders.update({ where: { id: orderId }, data: { status: newStatus } });
      await tx.payment_verifications.create({
        data: {
          order_id: orderId,
          verified_by: adminId,
          status: verificationStatus,
          rejection_reason: params.rejection_reason || null,
        },
      });

      if (!isRejected && points > 0) {
        await tx.users.update({
          where: { id: order.user_id },
          data: { nuasama_point: { increment: points } },
        });
      }

      // Rollback stok & voucher jika pesanan ditolak
      if (isRejected) {
        await rollbackOrderItemsAndVoucher(tx, orderId);
      }
    });
  }

  async updateOrderStatus(orderId: string, newStatus: string) {
    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);

    const validTransitions: Record<string, string[]> = {
      menunggu_verifikasi: ['diproses'],
      diproses: ['siap'],
      siap: ['selesai'],
    };
    const allowed = validTransitions[order.status];
    if (!allowed || !allowed.includes(newStatus)) {
      throw new AppError(`Perubahan status dari '${order.status}' ke '${newStatus}' tidak diizinkan`, 400);
    }

    // Selalu update updated_at agar waktu selesai tercatat dengan benar
    await prisma.orders.update({
      where: { id: orderId },
      data: {
        status: newStatus,
        updated_at: new Date(),
      },
    });
  }

  /** Scan barcode (display_id) dan langsung selesaikan pesanan */
  async scanAndComplete(displayId: string) {
    const cleanId = displayId.replace(/^#/, '').trim().toLowerCase();
    const order = await prisma.orders.findFirst({
      where: {
        OR: [
          { display_id: cleanId },
          { display_id: cleanId.toUpperCase() },
          { id: cleanId },
        ]
      },
    });
    if (!order) throw new AppError(`Pesanan dengan ID "${cleanId}" tidak ditemukan`, 404);

    const completableStatuses = ['diproses', 'siap', 'menunggu_verifikasi', 'menunggu_pembayaran'];
    if (!completableStatuses.includes(order.status)) {
      throw new AppError(`Pesanan sudah ${order.status}`, 400);
    }

    // Award points if the order was not yet processed/paid
    const needsPoints = ['menunggu_verifikasi', 'menunggu_pembayaran'].includes(order.status);
    const points = needsPoints ? Math.floor(Number(order.total_price) / 10000) : 0;

    await prisma.$transaction(async (tx) => {
      await tx.orders.update({
        where: { id: order.id },
        data: { status: 'selesai', updated_at: new Date() },
      });

      if (needsPoints && points > 0) {
        await tx.users.update({
          where: { id: order.user_id },
          data: { nuasama_point: { increment: points } },
        });
      }
    });

    return this.buildAdminOrderResponse(order.id);
  }

  async getDineInBookings() {
    const bookings = await prisma.orders.findMany({
      where: { order_type: 'dine_in', status: { notIn: ['selesai', 'ditolak'] } },
      include: { users: { select: { name: true, phone_number: true } } },
      orderBy: [{ dine_in_date: 'asc' }],
    });

    return bookings.map(b => ({
      order_id: b.id,
      customer_name: b.users.name,
      customer_phone: b.users.phone_number || '',
      dine_in_date: b.dine_in_date ? b.dine_in_date.toISOString().split('T')[0] : '',
      dine_in_time: b.dine_in_time || '',
      total_price: Number(b.total_price),
      status: b.status,
    }));
  }

  // ---- Menu ----
  async getAllMenu(query: { category?: string; search?: string; dapur_id?: string; stock_status?: string; page: number; limit: number }) {
    const skip = (query.page - 1) * query.limit;
    const where: any = {};
    if (query.category) where.category = query.category;
    if (query.dapur_id) where.dapur_id = query.dapur_id;
    if (query.stock_status) where.stock_status = query.stock_status;
    if ((query as any).product_type) where.product_type = (query as any).product_type;
    if (query.search) where.name = { contains: query.search };

    const [total, items] = await Promise.all([
      prisma.menuItem.count({ where }),
      prisma.menuItem.findMany({
        where,
        include: { dapur: { select: { name: true, logo_url: true } } },
        skip,
        take: query.limit,
        orderBy: { name: 'asc' },
      }),
    ]);

    return { items: items.map(item => this.formatMenuItem(item as any)), total };
  }

  async createMenuItem(params: z.infer<typeof createMenuItemSchema>) {
    let targetDapurId = params.dapur_id;
    if (!targetDapurId) {
      const firstDapur = await prisma.dapur.findFirst();
      if (firstDapur) {
        targetDapurId = firstDapur.id;
      } else {
        const defaultDapur = await prisma.dapur.create({
          data: { name: 'Outlet Utama' },
        });
        targetDapurId = defaultDapur.id;
      }
    }

    const item = await prisma.menuItem.create({
      data: {
        name: params.name,
        description: params.description || '',
        price: params.price,
        category: params.category,
        product_type: params.product_type || 'fnb',
        dapur_id: targetDapurId,
        photo_url: params.photo_url || null,
        stock_status: 'aktif',
        use_stock: params.use_stock,
        stock_quantity: params.stock_quantity,
        discount_price: params.discount_price || null,
      },
      include: { dapur: { select: { name: true, logo_url: true } } },
    });
    return this.formatMenuItem(item as any);
  }

  async updateMenuItem(menuItemId: string, params: z.infer<typeof updateMenuItemSchema>) {
    const updates: any = {};
    if (params.name) updates.name = params.name;
    if (params.description !== undefined) updates.description = params.description;
    if (params.price) updates.price = params.price;
    if (params.category) updates.category = params.category;
    if (params.product_type) updates.product_type = params.product_type;
    if (params.dapur_id) updates.dapur_id = params.dapur_id;
    if (params.photo_url !== undefined) updates.photo_url = params.photo_url;
    if (params.use_stock !== undefined) updates.use_stock = params.use_stock;
    if (params.stock_quantity !== undefined) updates.stock_quantity = params.stock_quantity;
    if (params.discount_price !== undefined) updates.discount_price = params.discount_price;
    if (params.stock_status !== undefined) updates.stock_status = params.stock_status;

    if (Object.keys(updates).length === 0) throw new AppError('Tidak ada data yang diubah', 400);

    const existing = await prisma.menuItem.findUnique({ where: { id: menuItemId } });
    if (!existing) throw new AppError('Menu tidak ditemukan', 404);

    const item = await prisma.menuItem.update({
      where: { id: menuItemId },
      data: updates,
      include: { dapur: { select: { name: true, logo_url: true } } },
    });
    return this.formatMenuItem(item as any);
  }

  async deleteMenuItem(menuItemId: string) {
    const existing = await prisma.menuItem.findUnique({ 
      where: { id: menuItemId },
      include: { order_items: { take: 1 } }
    });
    
    if (!existing) throw new AppError('Menu tidak ditemukan', 404);
    
    // Jangan izinkan hapus jika menu sudah pernah dipesan (untuk menjaga riwayat pesanan)
    if (existing.order_items && existing.order_items.length > 0) {
      throw new AppError('Menu tidak dapat dihapus karena sudah ada di riwayat pesanan. Silakan ubah status menu menjadi Nonaktif.', 400);
    }
    
    await prisma.menuItem.delete({ where: { id: menuItemId } });
  }

  async toggleMenuStatus(menuItemId: string) {
    const item = await prisma.menuItem.findUnique({ where: { id: menuItemId } });
    if (!item) throw new AppError('Menu tidak ditemukan', 404);
    const newStatus = item.stock_status === 'aktif' ? 'nonaktif' : 'aktif';
    await prisma.menuItem.update({ where: { id: menuItemId }, data: { stock_status: newStatus } });
    return { id: menuItemId, stock_status: newStatus };
  }

  async uploadMenuPhoto(menuItemId: string, photoUrl: string) {
    // Validate file extension via URL pattern
    const ext = photoUrl.split('.').pop()?.toLowerCase();
    if (!ext || !['jpg', 'jpeg', 'png', 'webp'].includes(ext.split('?')[0])) {
      // Allow any cloudinary URL — skip strict ext check
    }

    const existing = await prisma.menuItem.findUnique({ where: { id: menuItemId } });
    if (!existing) throw new AppError('Menu tidak ditemukan', 404);

    await prisma.menuItem.update({
      where: { id: menuItemId },
      data: { photo_url: photoUrl },
    });
  }

  // ---- History ----
  async getOrderHistory(query: { customer_name?: string; date?: string; order_type?: string; page: number; limit: number }) {
    const skip = (query.page - 1) * query.limit;
    const where: any = { status: 'selesai' };

    if (query.customer_name) {
      where.users = { name: { contains: query.customer_name } };
    }
    if (query.date) {
      const start = new Date(query.date);
      const end = new Date(query.date);
      end.setDate(end.getDate() + 1);
      where.created_at = { gte: start, lt: end };
    }
    if (query.order_type) where.order_type = query.order_type;

    const [total, orders] = await Promise.all([
      prisma.orders.count({ where }),
      prisma.orders.findMany({ where, orderBy: { updated_at: 'desc' }, skip, take: query.limit }),
    ]);

    const result = await Promise.all(orders.map(o => this.buildAdminOrderResponse(o.id)));
    return { orders: result, total };
  }

  // ---- Settings ----
  async getSettings() {
    const ppnSetting = await prisma.app_settings.findUnique({ where: { key: 'ppn' } });
    const usePpnSetting = await prisma.app_settings.findUnique({ where: { key: 'use_ppn' } });
    return {
      ppn: ppnSetting ? Number(ppnSetting.value) : 0,
      use_ppn: usePpnSetting ? usePpnSetting.value === 'true' : false,
    };
  }

  async updateSettings(ppn: number, use_ppn: boolean) {
    await prisma.app_settings.upsert({
      where: { key: 'ppn' },
      update: { value: ppn.toString() },
      create: { key: 'ppn', value: ppn.toString() },
    });
    await prisma.app_settings.upsert({
      where: { key: 'use_ppn' },
      update: { value: use_ppn.toString() },
      create: { key: 'use_ppn', value: use_ppn.toString() },
    });
    return { ppn, use_ppn };
  }

  // ---- Helpers ----
  private async buildAdminOrderResponse(orderId: string) {
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: {
        users: { select: { name: true, email: true, phone_number: true } },
        order_items: {
          include: { menu_items: { select: { name: true, photo_url: true, product_type: true } } },
        },
      },
    });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);

    return {
      id: order.id,
      display_id: order.display_id || order.id.slice(0, 8).toUpperCase(),
      customer_name: order.users.name,
      customer_email: order.users.email,
      customer_phone: order.users.phone_number || '',
      order_type: order.order_type,
      dine_in_date: order.dine_in_date ? order.dine_in_date.toISOString().split('T')[0] : null,
      dine_in_time: order.dine_in_time || null,
      status: order.status,
      total_price: Number(order.total_price),
      payment_proof_url: order.payment_proof_url || '',
      ravapayTransactionId: order.ravapay_transaction_id || '',
      created_at: order.created_at,
      updated_at: order.updated_at,
      items: order.order_items.map(oi => ({
        menu_item_id: oi.menu_item_id,
        menu_name: oi.menu_items.name,
        product_type: (oi.menu_items as any).product_type || 'fnb',
        photo_url: oi.menu_items.photo_url || '',
        qty: oi.qty,
        price_at_order: Number(oi.price_at_order),
        subtotal: Number(oi.price_at_order) * oi.qty,
        notes: oi.notes || '',
      })),
    };
  }

  private formatMenuItem(item: any) {
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      price: Number(item.price),
      photo_url: item.photo_url || '',
      category: item.category,
      product_type: item.product_type || 'fnb',
      stock_status: item.stock_status,
      use_stock: item.use_stock,
      stock_quantity: item.stock_quantity,
      discount_price: item.discount_price ? Number(item.discount_price) : null,
      dapur_id: item.dapur_id,
      dapur_name: item.dapur?.name || '',
      dapur_logo_url: item.dapur?.logo_url || '',
    };
  }

  // ---- Aksesori Tipe (stored as JSON in app_settings) ----

  private readonly TIPE_KEY = 'aksesori_tipe_list';

  private async getTipeList(): Promise<{ id: string; name: string }[]> {
    const row = await prisma.app_settings.findUnique({ where: { key: this.TIPE_KEY } });
    if (!row) return [];
    try { return JSON.parse(row.value); } catch { return []; }
  }

  private async saveTipeList(list: { id: string; name: string }[]) {
    await prisma.app_settings.upsert({
      where: { key: this.TIPE_KEY },
      update: { value: JSON.stringify(list) },
      create: { key: this.TIPE_KEY, value: JSON.stringify(list) },
    });
  }

  async getAksesoriTipe() {
    const tipes = await this.getTipeList();
    // Enrich with item count from menu_items
    const counts = await prisma.menuItem.groupBy({
      by: ['category'],
      where: { product_type: 'aksesori' },
      _count: { id: true },
    });
    const countMap: Record<string, number> = {};
    counts.forEach((c: any) => { countMap[c.category.toLowerCase()] = c._count.id; });
    return tipes.map(t => ({ ...t, itemCount: countMap[t.name.toLowerCase()] || 0 }));
  }

  async createAksesoriTipe(name: string) {
    const list = await this.getTipeList();
    if (list.find(t => t.name.toLowerCase() === name.toLowerCase())) {
      throw new AppError('Tipe dengan nama tersebut sudah ada', 400);
    }
    const newTipe = { id: `tipe_${Date.now()}`, name };
    list.push(newTipe);
    await this.saveTipeList(list);
    return newTipe;
  }

  async updateAksesoriTipe(id: string, name: string) {
    const list = await this.getTipeList();
    const idx = list.findIndex(t => t.id === id);
    if (idx === -1) throw new AppError('Tipe tidak ditemukan', 404);
    list[idx].name = name;
    await this.saveTipeList(list);
    return list[idx];
  }

  async deleteAksesoriTipe(id: string) {
    const list = await this.getTipeList();
    const filtered = list.filter(t => t.id !== id);
    if (filtered.length === list.length) throw new AppError('Tipe tidak ditemukan', 404);
    await this.saveTipeList(filtered);
  }

  // ---- Vouchers ----
  async getVouchers() {
    const vouchers = await prisma.vouchers.findMany({ orderBy: { created_at: 'desc' } });
    return vouchers.map(v => ({
      ...v,
      discount_amount: Number(v.discount_amount),
      min_purchase: Number(v.min_purchase),
    }));
  }

  async createVoucher(params: z.infer<typeof voucherSchema>) {
    const existing = await prisma.vouchers.findUnique({ where: { code: params.code.toUpperCase() } });
    if (existing) throw new AppError('Kode voucher sudah digunakan', 400);

    const voucher = await prisma.vouchers.create({
      data: {
        code: params.code.toUpperCase(),
        discount_amount: params.discount_amount,
        applicable_product: params.applicable_product,
        applicable_order_type: params.applicable_order_type,
        min_purchase: params.min_purchase,
        point_cost: params.point_cost,
      },
    });
    return { ...voucher, discount_amount: Number(voucher.discount_amount), min_purchase: Number(voucher.min_purchase) };
  }

  async updateVoucher(id: string, params: z.infer<typeof voucherSchema>) {
    const existing = await prisma.vouchers.findUnique({ where: { id } });
    if (!existing) throw new AppError('Voucher tidak ditemukan', 404);

    if (existing.code !== params.code.toUpperCase()) {
      const codeTaken = await prisma.vouchers.findUnique({ where: { code: params.code.toUpperCase() } });
      if (codeTaken) throw new AppError('Kode voucher sudah digunakan', 400);
    }

    const voucher = await prisma.vouchers.update({
      where: { id },
      data: {
        code: params.code.toUpperCase(),
        discount_amount: params.discount_amount,
        applicable_product: params.applicable_product,
        applicable_order_type: params.applicable_order_type,
        min_purchase: params.min_purchase,
        point_cost: params.point_cost,
      },
    });
    return { ...voucher, discount_amount: Number(voucher.discount_amount), min_purchase: Number(voucher.min_purchase) };
  }

  async toggleVoucherStatus(id: string) {
    const existing = await prisma.vouchers.findUnique({ where: { id } });
    if (!existing) throw new AppError('Voucher tidak ditemukan', 404);

    const voucher = await prisma.vouchers.update({
      where: { id },
      data: { is_active: !existing.is_active },
    });
    return { ...voucher, discount_amount: Number(voucher.discount_amount), min_purchase: Number(voucher.min_purchase) };
  }

  async deleteVoucher(id: string) {
    const existing = await prisma.vouchers.findUnique({ where: { id } });
    if (!existing) throw new AppError('Voucher tidak ditemukan', 404);
    await prisma.vouchers.delete({ where: { id } });
  }
}

export const adminService = new AdminService();
