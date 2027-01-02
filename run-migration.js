const db = require('./src/models');
const bcrypt = require('bcryptjs');

function isDuplicateSchemaError(e) {
  const m = e?.message || '';
  return (
    m.includes('Duplicate column') ||
    m.includes('Duplicate key') ||
    m.includes('Duplicate') ||
    m.includes('already exists')
  );
}

/**
 * permissions.module / permissions.action became VARCHAR (see src/database/accessControl.setup.js).
 * Legacy steps below that re-declare them as ENUMs must only run while the column is still an ENUM.
 */
async function permissionsColumnIsEnum(column) {
  try {
    const [rows] = await db.sequelize.query(
      `SELECT DATA_TYPE AS t FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'permissions' AND COLUMN_NAME = ?`,
      { replacements: [column] }
    );
    return rows.length > 0 && rows[0].t === 'enum';
  } catch (e) {
    return false;
  }
}

/**
 * Once the dynamic access-control system is initialised, role permissions are managed from the
 * Roles UI. The legacy steps below re-seed role_permissions on every run, which would overwrite
 * admin edits — so after initialisation, writes to role_permissions made by this script are skipped.
 */
async function freezeRolePermissionSeeding() {
  let initialised = false;
  try {
    const [rows] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'workflow.manager' LIMIT 1`);
    initialised = rows.length > 0;
  } catch (e) { /* fresh database */ }
  if (!initialised) return () => {};
  console.log('Access control already initialised — role_permissions seeding steps will be skipped.');
  const original = db.sequelize.query.bind(db.sequelize);
  db.sequelize.query = (sql, opts) => {
    const s = typeof sql === 'string' ? sql : (sql && sql.query) || '';
    if (/\brole_permissions\b/i.test(s) && /^\s*(INSERT|DELETE|REPLACE|UPDATE)\b/i.test(s)) {
      return Promise.resolve([[], 0]);
    }
    return original(sql, opts);
  };
  return () => { db.sequelize.query = original; };
}

async function runMigration() {
  try {
    const restoreQuery = await freezeRolePermissionSeeding();
    // Added first: later steps read deals through the model, which includes this column.
    try { await db.sequelize.query("ALTER TABLE deals ADD COLUMN pickup_channel VARCHAR(20) NOT NULL DEFAULT 'normal'"); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  deals.pickup_channel:', e.message); }
    console.log('Creating material_types table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS material_types (
        id INT AUTO_INCREMENT PRIMARY KEY,
        value VARCHAR(100) NOT NULL UNIQUE,
        display_name VARCHAR(100) NOT NULL,
        display_order INT DEFAULT 0,
        is_active TINYINT(1) DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);

    console.log('Creating deal_inspection_requests table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS deal_inspection_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        deal_id INT NOT NULL,
        material_type_id INT NULL,
        quantity VARCHAR(100) NULL,
        safety_tools_required TINYINT(1) DEFAULT 0,
        supporting_documents TEXT NULL,
        requested_by INT NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_deal_id (deal_id)
      )
    `);

    console.log('Adding columns to deal_inspection_requests...');
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN location VARCHAR(255) NULL`);
    } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN gate_pass_requirement VARCHAR(10) NULL`);
    } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN service_type VARCHAR(50) NULL`);
    } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN location_type VARCHAR(50) NULL`);
    } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN quantity_uom VARCHAR(50) NULL`);
    } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN safety_tools TEXT NULL COMMENT 'JSON array of selected safety tool keys'`);
    } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }

    console.log('Creating deal_inspection_reports table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS deal_inspection_reports (
        id INT AUTO_INCREMENT PRIMARY KEY,
        deal_id INT NOT NULL,
        inspection_datetime DATETIME NULL,
        approximate_weight DECIMAL(15,2) NULL,
        weight_uom VARCHAR(20) NULL,
        cargo_type VARCHAR(50) NULL,
        transportation_arrangement VARCHAR(50) NULL,
        approximate_value DECIMAL(15,2) NULL,
        images TEXT NULL,
        inspector_id INT NULL,
        approved_by_id INT NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_deal_id (deal_id)
      )
    `);

    console.log('Creating deal_wds_attachments table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS deal_wds_attachments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        deal_wds_id INT NOT NULL,
        file_path VARCHAR(500) NOT NULL,
        file_name VARCHAR(255) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_deal_wds_id (deal_wds_id)
      )
    `);

    console.log('Creating deal_images table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS deal_images (
        id INT AUTO_INCREMENT PRIMARY KEY,
        deal_id INT NOT NULL,
        file_path VARCHAR(500) NOT NULL,
        display_order INT DEFAULT 0,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_deal_id (deal_id)
      )
    `);

    console.log('Creating deal_terms table (multi-select Terms & Conditions)...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS deal_terms (
        id INT AUTO_INCREMENT PRIMARY KEY,
        deal_id INT NOT NULL,
        terms_and_conditions_id INT NOT NULL,
        sort_order INT DEFAULT 0,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_deal_id (deal_id),
        INDEX idx_terms_id (terms_and_conditions_id),
        UNIQUE KEY uk_deal_terms (deal_id, terms_and_conditions_id)
      )
    `);

    console.log('Migrating existing deal terms...');
    try {
      const [deals] = await db.sequelize.query(`
        SELECT id, terms_and_conditions_id FROM deals 
        WHERE terms_and_conditions_id IS NOT NULL AND deleted_at IS NULL
      `);
      if (deals && deals.length > 0) {
        // NOTE: this cannot rely on INSERT IGNORE for idempotency — the unique key
        // uk_deal_terms is dropped further down this same script (terms are reusable
        // across deals), so a blind INSERT IGNORE appends a duplicate on every run.
        // Guard on an explicit existence check instead.
        let inserted = 0;
        for (const d of deals) {
          const [existing] = await db.sequelize.query(
            `SELECT id FROM deal_terms WHERE deal_id = ? AND terms_and_conditions_id = ? LIMIT 1`,
            { replacements: [d.id, d.terms_and_conditions_id] }
          );
          if (existing.length === 0) {
            await db.sequelize.query(`
              INSERT INTO deal_terms (deal_id, terms_and_conditions_id, sort_order, created_at, updated_at)
              VALUES (?, ?, 0, NOW(), NOW())
            `, { replacements: [d.id, d.terms_and_conditions_id] });
            inserted += 1;
          }
        }
        console.log(`  Migrated ${inserted} deal(s) to deal_terms (${deals.length - inserted} already present)`);
      }
    } catch (e) {
      console.warn('  Could not migrate existing deal terms:', e.message);
    }

    console.log('Inserting default material types...');
    await db.sequelize.query(`
      INSERT IGNORE INTO material_types (value, display_name, display_order, is_active, created_at, updated_at)
      VALUES
        ('metal', 'Metal', 1, 1, NOW(), NOW()),
        ('plastic', 'Plastic', 2, 1, NOW(), NOW()),
        ('paper', 'Paper', 3, 1, NOW(), NOW()),
        ('glass', 'Glass', 4, 1, NOW(), NOW()),
        ('organic', 'Organic', 5, 1, NOW(), NOW()),
        ('electronic', 'Electronic', 6, 1, NOW(), NOW()),
        ('hazardous', 'Hazardous', 7, 1, NOW(), NOW()),
        ('other', 'Other', 99, 1, NOW(), NOW())
    `);

    console.log('Creating quotations table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS quotations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        deal_id INT NOT NULL,
        prepared_by INT NOT NULL,
        quotation_date DATE NOT NULL,
        quotation_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        currency VARCHAR(10) DEFAULT 'AED',
        status VARCHAR(50) NOT NULL DEFAULT 'draft',
        remarks TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_tenant_id (tenant_id),
        INDEX idx_deal_id (deal_id),
        INDEX idx_prepared_by (prepared_by),
        INDEX idx_status (status)
      )
    `);

    console.log('Creating quotation_statuses table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS quotation_statuses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        value VARCHAR(50) NOT NULL UNIQUE,
        display_name VARCHAR(100) NOT NULL,
        display_order INT DEFAULT 0,
        is_active TINYINT(1) DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await db.sequelize.query(`
      INSERT IGNORE INTO quotation_statuses (value, display_name, display_order, is_active, created_at, updated_at)
      VALUES
        ('draft', 'Draft', 1, 1, NOW(), NOW()),
        ('sent', 'Sent', 2, 1, NOW(), NOW()),
        ('approved', 'Approved', 3, 1, NOW(), NOW()),
        ('rejected', 'Rejected', 4, 1, NOW(), NOW())
    `);

    console.log('Creating purchase_orders table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        supplier_id INT NOT NULL,
        po_date DATE NOT NULL,
        expected_delivery VARCHAR(255) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_tenant_id (tenant_id),
        INDEX idx_supplier_id (supplier_id)
      )
    `);

    console.log('Creating purchase_order_items table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        purchase_order_id INT NOT NULL,
        product_service_id INT NOT NULL,
        item_description TEXT NULL,
        quantity VARCHAR(100) NOT NULL,
        price VARCHAR(100) NOT NULL,
        total VARCHAR(100) NOT NULL,
        sort_order INT DEFAULT 0,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_purchase_order_id (purchase_order_id)
      )
    `);

    console.log('Creating purchase_order_terms table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS purchase_order_terms (
        id INT AUTO_INCREMENT PRIMARY KEY,
        purchase_order_id INT NOT NULL,
        terms_and_conditions_id INT NOT NULL,
        sort_order INT DEFAULT 0,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_purchase_order_id (purchase_order_id),
        UNIQUE KEY uk_po_terms (purchase_order_id, terms_and_conditions_id)
      )
    `);

    console.log('Creating purchase_order_statuses table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS purchase_order_statuses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        value VARCHAR(50) NOT NULL UNIQUE,
        display_name VARCHAR(100) NOT NULL,
        display_order INT DEFAULT 0,
        is_active TINYINT(1) DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await db.sequelize.query(`
      INSERT IGNORE INTO purchase_order_statuses (value, display_name, display_order, is_active, created_at, updated_at)
      VALUES
        ('draft', 'Draft', 1, 1, NOW(), NOW()),
        ('sent', 'Sent', 2, 1, NOW(), NOW()),
        ('approved', 'Approved', 3, 1, NOW(), NOW()),
        ('rejected', 'Rejected', 4, 1, NOW(), NOW()),
        ('delivered', 'Delivered', 5, 1, NOW(), NOW())
    `);

    console.log('Adding deal_id to purchase_orders...');
    try { await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN deal_id INT NULL, ADD INDEX idx_deal_id (deal_id)`); } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }

    console.log('Adding status to purchase_orders...');
    try {
      await db.sequelize.query(
        `ALTER TABLE purchase_orders ADD COLUMN status VARCHAR(50) NOT NULL DEFAULT 'draft'`
      );
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  status column already present');
    }
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD INDEX idx_po_status (status)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  idx_po_status already present');
    }

    console.log('Adding companies.type, suppliers.type, contacts.last_name...');
    try { await db.sequelize.query(`ALTER TABLE contacts MODIFY last_name VARCHAR(100) NULL`); } catch (e) { if (!e.message?.includes('Duplicate') && !e.message?.includes('Unknown column')) throw e; }
    try { await db.sequelize.query(`ALTER TABLE companies ADD COLUMN type ENUM('individual','organization') DEFAULT 'organization'`); } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try { await db.sequelize.query(`ALTER TABLE suppliers ADD COLUMN type ENUM('individual','organization') DEFAULT 'organization'`); } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }

    console.log('Adding vat_number to companies and suppliers...');
    try { await db.sequelize.query(`ALTER TABLE companies ADD COLUMN vat_number VARCHAR(50) NULL`); } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }
    try { await db.sequelize.query(`ALTER TABLE suppliers ADD COLUMN vat_number VARCHAR(50) NULL`); } catch (e) { if (!e.message?.includes('Duplicate')) throw e; }

    console.log('Ensuring super_admin role exists...');
    const [existingSuperAdmin] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'super_admin' AND tenant_id IS NULL LIMIT 1`);
    if (!existingSuperAdmin || existingSuperAdmin.length === 0) {
      await db.sequelize.query(`
        INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
        VALUES (NULL, 'super_admin', 'Super Administrator', 'Full system access - manage roles, permissions, and users', 1, 'active', NOW(), NOW())
      `);
      console.log('  Created super_admin role');
    } else {
      console.log('  super_admin role already exists');
    }

    console.log('Ensuring super_admin user exists...');
    const SUPER_ADMIN_EMAIL = 'superadmin@clearearth.com';
    const SUPER_ADMIN_PASSWORD = 'SuperAdmin123!';
    const [existingUser] = await db.sequelize.query(`SELECT id FROM users WHERE email = ? LIMIT 1`, {
      replacements: [SUPER_ADMIN_EMAIL],
    });
    if (!existingUser || existingUser.length === 0) {
      const [roleRows] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'super_admin' AND tenant_id IS NULL LIMIT 1`);
      const [tenantRows] = await db.sequelize.query(`SELECT id FROM tenants LIMIT 1`);
      const superAdminRoleId = roleRows?.[0]?.id;
      const tenantId = tenantRows?.[0]?.id || 1;
      if (superAdminRoleId) {
        const hashedPassword = await bcrypt.hash(SUPER_ADMIN_PASSWORD, 10);
        await db.sequelize.query(
          `INSERT INTO users (tenant_id, role_id, username, email, password, first_name, last_name, status, email_verified_at, created_at, updated_at)
           VALUES (?, ?, 'superadmin', ?, ?, 'Super', 'Admin', 'active', NOW(), NOW(), NOW())`,
          { replacements: [tenantId, superAdminRoleId, SUPER_ADMIN_EMAIL, hashedPassword] }
        );
        console.log('  Created super_admin user: ' + SUPER_ADMIN_EMAIL + ' / ' + SUPER_ADMIN_PASSWORD);
      } else {
        console.log('  Skipped super_admin user - role not found');
      }
    } else {
      console.log('  super_admin user already exists');
    }

    console.log('Adding inspection_requests and inspection_reports to permissions module enum...');
    try {
      if (await permissionsColumnIsEnum('module')) await db.sequelize.query(`
        ALTER TABLE permissions MODIFY COLUMN module ENUM(
          'users','roles','contacts','companies','suppliers','leads','products','deals',
          'inspection_requests','inspection_reports'
        ) NOT NULL
      `);
    } catch (e) {
      if (!e.message?.includes('Duplicate') && !e.message?.includes('already exists')) console.warn('  Enum alter:', e.message);
    }

    console.log('Ensuring inspection permissions exist...');
    const inspectionPerms = [
      ['inspection_requests.read', 'Read Inspection Requests', 'inspection_requests', 'read'],
      ['inspection_reports.read', 'Read Inspection Reports', 'inspection_reports', 'read'],
      ['inspection_reports.create', 'Create Inspection Reports', 'inspection_reports', 'create'],
      ['inspection_reports.update', 'Update Inspection Reports', 'inspection_reports', 'update'],
    ];
    for (const [name, displayName, mod, act] of inspectionPerms) {
      try {
        await db.sequelize.query(
          `INSERT IGNORE INTO permissions (name, display_name, module, action, description) VALUES (?, ?, ?, ?, ?)`,
          { replacements: [name, displayName, mod, act, `Permission to ${act} ${mod.replace('_', ' ')}`] }
        );
      } catch (e) {
        if (!e.message?.includes('Duplicate') && !e.message?.includes('ER_DUP_ENTRY')) console.warn('  Perm insert:', e.message);
      }
    }

    console.log('Ensuring inspection_team role exists...');
    const [existingInspectionTeam] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'inspection_team' AND tenant_id IS NULL LIMIT 1`);
    if (!existingInspectionTeam || existingInspectionTeam.length === 0) {
      await db.sequelize.query(`
        INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
        VALUES (NULL, 'inspection_team', 'Inspection Team', 'View inspection requests and add inspection reports', 1, 'active', NOW(), NOW())
      `);
      const [[roleRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'inspection_team' AND tenant_id IS NULL LIMIT 1`);
      if (roleRow?.id) {
        const [permRows] = await db.sequelize.query(`SELECT id FROM permissions WHERE module IN ('inspection_requests','inspection_reports')`);
        for (const p of permRows || []) {
          try {
            await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, {
              replacements: [roleRow.id, p.id],
            });
          } catch (e) { /* ignore dupes */ }
        }
        console.log('  Created inspection_team role with inspection permissions');
      }
    } else {
      console.log('  inspection_team role already exists');
    }
    // Ensure inspection_team has users.read (for inspectors dropdown)
    const [inspRoleRows] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'inspection_team' AND tenant_id IS NULL LIMIT 1`);
    if (inspRoleRows?.[0]?.id) {
      const [usersReadPerm] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'users.read' LIMIT 1`);
      if (usersReadPerm?.[0]?.id) {
        try { await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [inspRoleRows[0].id, usersReadPerm[0].id] }); } catch (e) { /* ignore */ }
      }
    }

    console.log('Assigning all permissions to tenant_admin and admin roles...');
    const [adminRoles] = await db.sequelize.query(`SELECT id, name FROM roles WHERE name IN ('tenant_admin', 'admin')`);
    const [allPerms] = await db.sequelize.query(`SELECT id FROM permissions`);
    for (const role of adminRoles || []) {
      for (const perm of allPerms || []) {
        try {
          await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, {
            replacements: [role.id, perm.id],
          });
        } catch (e) { /* ignore */ }
      }
      console.log(`  Assigned ${(allPerms || []).length} permissions to ${role.name} (role id ${role.id})`);
    }

    console.log('Adding supplier_id to contacts...');
    try { await db.sequelize.query(`ALTER TABLE contacts ADD COLUMN supplier_id INT NULL, ADD INDEX idx_supplier_id (supplier_id)`); } catch (e) { if (!e.message?.includes('Duplicate') && !e.message?.includes('Unknown column')) console.warn(e.message); }

    console.log('Adding downstream_partner_supplier_id to deals...');
    try { await db.sequelize.query(`ALTER TABLE deals ADD COLUMN downstream_partner_supplier_id INT NULL, ADD INDEX idx_downstream_partner_supplier (downstream_partner_supplier_id)`); } catch (e) { if (!e.message?.includes('Duplicate') && !e.message?.includes('Unknown column')) console.warn(e.message); }

    console.log('Adding company_id to purchase_orders, supplier_id nullable...');
    try { await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN company_id INT NULL, ADD INDEX idx_po_company (company_id)`); } catch (e) { if (!e.message?.includes('Duplicate') && !e.message?.includes('Unknown column')) console.warn(e.message); }
    try { await db.sequelize.query(`ALTER TABLE purchase_orders MODIFY supplier_id INT NULL`); } catch (e) { if (!e.message?.includes('Duplicate')) console.warn(e.message); }

    console.log('Adding created_by to contacts, companies, and leads...');
    try { await db.sequelize.query(`ALTER TABLE contacts ADD COLUMN created_by INT NULL`); } catch (e) { if (!e.message?.includes('Duplicate')) console.warn(e.message); }
    try { await db.sequelize.query(`ALTER TABLE companies ADD COLUMN created_by INT NULL`); } catch (e) { if (!e.message?.includes('Duplicate')) console.warn(e.message); }
    try { await db.sequelize.query(`ALTER TABLE leads ADD COLUMN created_by INT NULL`); } catch (e) { if (!e.message?.includes('Duplicate')) console.warn(e.message); }

    const salesPermQuery = `
      SELECT id FROM permissions WHERE module IN ('leads','deals','contacts','companies','inspection_requests','inspection_reports')
      OR name LIKE 'leads.%' OR name LIKE 'deals.%' OR name LIKE 'contacts.%' OR name LIKE 'companies.%'
      OR name LIKE 'inspection_requests.%' OR name LIKE 'inspection_reports.%'
    `;
    const salesManagerPermQuery = `
      SELECT id FROM permissions WHERE module IN ('leads','deals','contacts','companies','suppliers','inspection_requests','inspection_reports')
      OR name LIKE 'leads.%' OR name LIKE 'deals.%' OR name LIKE 'contacts.%' OR name LIKE 'companies.%'
      OR name LIKE 'suppliers.%' OR name LIKE 'inspection_requests.%' OR name LIKE 'inspection_reports.%'
    `;

    console.log('Ensuring sales_manager role exists...');
    const [existingSalesManager] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'sales_manager' AND tenant_id IS NULL LIMIT 1`);
    if (!existingSalesManager || existingSalesManager.length === 0) {
      await db.sequelize.query(`
        INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
        VALUES (NULL, 'sales_manager', 'Sales Manager', 'Full access to leads, deals, contacts, quotations, inspection requests', 1, 'active', NOW(), NOW())
      `);
      console.log('  Created sales_manager role');
    } else {
      console.log('  sales_manager role already exists');
    }
    const [smRows] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'sales_manager' AND tenant_id IS NULL LIMIT 1`);
    if (smRows?.[0]?.id) {
      const [permRows] = await db.sequelize.query(salesManagerPermQuery);
      for (const p of permRows || []) {
        try { await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [smRows[0].id, p.id] }); } catch (e) { /* ignore */ }
      }
      // Sales Manager needs users.read for assignee dropdowns
      const [extraPerms] = await db.sequelize.query(`SELECT id FROM permissions WHERE name IN ('users.read')`);
      for (const p of extraPerms || []) {
        try { await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [smRows[0].id, p.id] }); } catch (e) { /* ignore */ }
      }
      console.log(`  Assigned permissions to sales_manager`);
    }

    console.log('Ensuring sales role exists...');
    const [existingSales] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'sales' AND tenant_id IS NULL LIMIT 1`);
    if (!existingSales || existingSales.length === 0) {
      await db.sequelize.query(`
        INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
        VALUES (NULL, 'sales', 'Sales', 'Access to own leads, deals, contacts, quotations, and inspection requests only', 1, 'active', NOW(), NOW())
      `);
      console.log('  Created sales role');
    } else {
      console.log('  sales role already exists');
    }
    const [sRows] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'sales' AND tenant_id IS NULL LIMIT 1`);
    if (sRows?.[0]?.id) {
      const [permRows] = await db.sequelize.query(salesPermQuery);
      for (const p of permRows || []) {
        try { await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [sRows[0].id, p.id] }); } catch (e) { /* ignore */ }
      }
      // Sales needs users.read for dropdowns and supplier list + add/edit vendors on deals
      const [extraPerms] = await db.sequelize.query(`SELECT id FROM permissions WHERE name IN ('users.read', 'suppliers.read', 'suppliers.create', 'suppliers.update')`);
      for (const p of extraPerms || []) {
        try { await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [sRows[0].id, p.id] }); } catch (e) { /* ignore */ }
      }
      console.log(`  Assigned permissions to sales`);
    }

    console.log('Creating work_orders table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS work_orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        deal_id INT NULL,
        title VARCHAR(255) NULL,
        notes TEXT NULL,
        status ENUM('draft','in_progress','completed','cancelled') NOT NULL DEFAULT 'draft',
        created_by INT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        deleted_at DATETIME NULL,
        INDEX idx_work_orders_tenant (tenant_id),
        INDEX idx_work_orders_deal (deal_id),
        INDEX idx_work_orders_status (status)
      )
    `);

    console.log('Creating work_order_tasks table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS work_order_tasks (
        id INT AUTO_INCREMENT PRIMARY KEY,
        work_order_id INT NOT NULL,
        type_of_work VARCHAR(255) NULL,
        expense DECIMAL(15,2) NULL,
        estimated_duration VARCHAR(100) NULL,
        start_date DATE NULL,
        end_date DATE NULL,
        assigned_to INT NULL,
        status ENUM('not_started','in_progress','completed') NOT NULL DEFAULT 'not_started',
        notes TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_work_order_tasks_wo (work_order_id),
        INDEX idx_work_order_tasks_assigned (assigned_to)
      )
    `);

    console.log('Creating work_types table and linking work_order_tasks...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS work_types (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        name VARCHAR(255) NOT NULL,
        display_order INT DEFAULT 0,
        is_active TINYINT(1) DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        UNIQUE KEY uk_work_types_tenant_name (tenant_id, name),
        INDEX idx_work_types_tenant (tenant_id),
        CONSTRAINT fk_work_types_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id)
      )
    `);
    try {
      await db.sequelize.query('ALTER TABLE work_order_tasks ADD COLUMN work_type_id INT NULL');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query('ALTER TABLE work_order_tasks ADD INDEX idx_work_order_tasks_work_type (work_type_id)');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`
        ALTER TABLE work_order_tasks
        ADD CONSTRAINT fk_work_order_tasks_work_type FOREIGN KEY (work_type_id) REFERENCES work_types(id)
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }

    console.log('Dropping unique constraint uk_deal_terms from deal_terms (terms can be reused across deals)...');
    try {
      await db.sequelize.query(`ALTER TABLE deal_terms DROP INDEX uk_deal_terms`);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !e.message?.includes("Can't DROP") && !e.message?.includes('check that column/key exists')) throw e;
    }

    console.log('Adding company documentation columns (trade license, VAT cert, bank)...');
    const docCols = [
      'trade_license_file_path VARCHAR(500) NULL',
      'trade_license_number VARCHAR(100) NULL',
      'trade_license_name VARCHAR(255) NULL',
      'trade_license_expiry_date DATE NULL',
      'vat_certificate_file_path VARCHAR(500) NULL',
      'vat_certificate_trn VARCHAR(50) NULL',
      'bank_details_file_path VARCHAR(500) NULL',
      'bank_name VARCHAR(200) NULL',
      'bank_iban VARCHAR(50) NULL',
    ];
    for (const col of docCols) {
      try {
        await db.sequelize.query(`ALTER TABLE companies ADD COLUMN ${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
      }
      try {
        await db.sequelize.query(`ALTER TABLE suppliers ADD COLUMN ${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
      }
    }

    console.log('Updating deal statuses to new pipeline values...');
    // Must remap data before narrowing ENUM — convert to VARCHAR, map legacy values, then apply new ENUM.
    try {
      await db.sequelize.query(`
        ALTER TABLE deals MODIFY COLUMN status VARCHAR(50) NOT NULL DEFAULT 'new'
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !e.message?.includes('Duplicate')) console.warn('  deal status → varchar:', e.message);
    }
    try {
      await db.sequelize.query(`
        UPDATE deals SET status = CASE LOWER(TRIM(status))
          WHEN 'draft' THEN 'new'
          WHEN 'pending' THEN 'negotiation'
          WHEN 'approved' THEN 'approved'
          WHEN 'in_progress' THEN 'negotiation'
          WHEN 'completed' THEN 'won'
          WHEN 'cancelled' THEN 'lost'
          ELSE status
        END
      `);
    } catch (e) { console.warn('  deal status remap:', e.message); }
    try {
      await db.sequelize.query(`
        UPDATE deals SET status = 'new'
        WHERE status NOT IN ('new','approved','quotation_sent','negotiation','won','lost')
      `);
    } catch (e) { console.warn('  deal status fallback:', e.message); }
    try {
      await db.sequelize.query(`
        ALTER TABLE deals
          MODIFY COLUMN status ENUM('new','approved','quotation_sent','negotiation','won','lost') NOT NULL DEFAULT 'new'
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !e.message?.includes('already exists')) console.warn('  deal status enum final:', e.message);
    }
    try {
      await db.sequelize.query(`DELETE FROM deal_statuses`);
      await db.sequelize.query(`
        INSERT INTO deal_statuses (value, display_name, display_order, is_active, created_at, updated_at) VALUES
          ('new',            'New',             1, 1, NOW(), NOW()),
          ('approved',       'Approved',        2, 1, NOW(), NOW()),
          ('quotation_sent', 'Quotation Sent',  3, 1, NOW(), NOW()),
          ('negotiation',    'Negotiation',     4, 1, NOW(), NOW()),
          ('won',            'Won',             5, 1, NOW(), NOW()),
          ('lost',           'Lost',            6, 1, NOW(), NOW())
      `);
    } catch (e) { console.warn('  deal_statuses seed:', e.message); }

    console.log('Adding loss_reason to deals...');
    try {
      await db.sequelize.query(`ALTER TABLE deals ADD COLUMN loss_reason TEXT NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  loss_reason:', e.message); }

    console.log('Adding status to deal_inspection_requests...');
    try {
      await db.sequelize.query(`
        ALTER TABLE deal_inspection_requests
          ADD COLUMN status ENUM('request_submitted','team_assigned','inspection_completed','report_submitted') NOT NULL DEFAULT 'request_submitted'
      `);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  inspection status:', e.message); }

    console.log('Adding inspection_requests.update permission...');
    try {
      await db.sequelize.query(`
        INSERT IGNORE INTO permissions (name, display_name, module, action, description)
        VALUES ('inspection_requests.update', 'Update Inspection Requests', 'inspection_requests', 'update', 'Permission to update inspection requests')
      `);
    } catch (e) { console.warn('  inspection_requests.update perm:', e.message); }

    console.log('Updating quotation statuses...');
    try {
      await db.sequelize.query(`DELETE FROM quotation_statuses`);
      await db.sequelize.query(`
        INSERT INTO quotation_statuses (value, display_name, display_order, is_active, created_at, updated_at) VALUES
          ('new',          'New',          1, 1, NOW(), NOW()),
          ('sent',         'Sent',         2, 1, NOW(), NOW()),
          ('under_review', 'Under Review', 3, 1, NOW(), NOW()),
          ('revised',      'Revised',      4, 1, NOW(), NOW()),
          ('approved',     'Approved',     5, 1, NOW(), NOW()),
          ('rejected',     'Rejected',     6, 1, NOW(), NOW())
      `);
    } catch (e) { console.warn('  quotation_statuses seed:', e.message); }
    try {
      await db.sequelize.query(`UPDATE quotations SET status = 'new' WHERE status NOT IN ('new','sent','under_review','revised','approved','rejected')`);
    } catch (e) { console.warn('  quotation status update:', e.message); }

    console.log('Updating purchase order statuses...');
    try {
      await db.sequelize.query(`DELETE FROM purchase_order_statuses`);
      await db.sequelize.query(`
        INSERT INTO purchase_order_statuses (value, display_name, display_order, is_active, created_at, updated_at) VALUES
          ('new',          'New',          1, 1, NOW(), NOW()),
          ('sent',         'Sent',         2, 1, NOW(), NOW()),
          ('under_review', 'Under Review', 3, 1, NOW(), NOW()),
          ('revised',      'Revised',      4, 1, NOW(), NOW()),
          ('approved',     'Approved',     5, 1, NOW(), NOW()),
          ('rejected',     'Rejected',     6, 1, NOW(), NOW())
      `);
    } catch (e) { console.warn('  purchase_order_statuses seed:', e.message); }
    try {
      await db.sequelize.query(`UPDATE purchase_orders SET status = 'new' WHERE status NOT IN ('new','sent','under_review','revised','approved','rejected')`);
    } catch (e) { console.warn('  purchase_order status update:', e.message); }

    console.log('Adding work_types.is_default and work_order_task_expenses...');
    try {
      await db.sequelize.query('ALTER TABLE work_types ADD COLUMN is_default TINYINT(1) NOT NULL DEFAULT 0');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS work_order_task_expenses (
          id INT AUTO_INCREMENT PRIMARY KEY,
          work_order_task_id INT NOT NULL,
          description VARCHAR(255) NULL,
          amount DECIMAL(15,2) NOT NULL,
          sort_order INT DEFAULT 0,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          INDEX idx_wote_task (work_order_task_id),
          CONSTRAINT fk_wote_task FOREIGN KEY (work_order_task_id) REFERENCES work_order_tasks(id) ON DELETE CASCADE
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !String(e.message || '').includes('already exists')) throw e;
    }
    try {
      await db.sequelize.query(`
        INSERT INTO work_order_task_expenses (work_order_task_id, description, amount, sort_order, created_at, updated_at)
        SELECT wot.id, NULL, wot.expense, 0, NOW(), NOW()
        FROM work_order_tasks wot
        LEFT JOIN work_order_task_expenses e ON e.work_order_task_id = wot.id
        WHERE wot.expense IS NOT NULL AND CAST(wot.expense AS DECIMAL(15,2)) != 0 AND e.id IS NULL
      `);
    } catch (e) {
      console.warn('  backfill task expenses:', e.message);
    }

    console.log('Adding deal_items.unit_of_measure...');
    try {
      await db.sequelize.query('ALTER TABLE deal_items ADD COLUMN unit_of_measure VARCHAR(100) NULL');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`
        UPDATE deal_items di
        INNER JOIN products_services ps ON ps.id = di.product_service_id
        SET di.unit_of_measure = ps.unit_of_measure
        WHERE (di.unit_of_measure IS NULL OR di.unit_of_measure = '')
          AND ps.unit_of_measure IS NOT NULL AND TRIM(ps.unit_of_measure) != ''
      `);
    } catch (e) {
      console.warn('  deal_items UOM backfill:', e.message);
    }

    console.log('Creating proforma_invoices tables...');
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS proforma_invoices (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          quotation_id INT NOT NULL,
          deal_id INT NOT NULL,
          proforma_number VARCHAR(50) NOT NULL,
          invoice_date DATE NOT NULL,
          currency VARCHAR(10) DEFAULT 'AED',
          subtotal DECIMAL(15,2) NOT NULL DEFAULT 0,
          vat_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
          vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          total DECIMAL(15,2) NOT NULL DEFAULT 0,
          remarks TEXT NULL,
          created_by INT NOT NULL,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          INDEX idx_pi_tenant (tenant_id),
          INDEX idx_pi_quotation (quotation_id),
          INDEX idx_pi_deal (deal_id),
          UNIQUE KEY uk_tenant_proforma_number (tenant_id, proforma_number),
          CONSTRAINT fk_pi_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
          CONSTRAINT fk_pi_quotation FOREIGN KEY (quotation_id) REFERENCES quotations(id),
          CONSTRAINT fk_pi_deal FOREIGN KEY (deal_id) REFERENCES deals(id),
          CONSTRAINT fk_pi_user FOREIGN KEY (created_by) REFERENCES users(id)
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !String(e.message || '').includes('already exists')) throw e;
    }
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS proforma_invoice_items (
          id INT AUTO_INCREMENT PRIMARY KEY,
          proforma_invoice_id INT NOT NULL,
          product_service_id INT NULL,
          description TEXT NULL,
          quantity DECIMAL(15,4) NOT NULL DEFAULT 1,
          unit_price DECIMAL(15,2) NOT NULL DEFAULT 0,
          line_total DECIMAL(15,2) NOT NULL DEFAULT 0,
          unit_of_measure VARCHAR(100) NULL,
          sort_order INT DEFAULT 0,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          INDEX idx_pii_pi (proforma_invoice_id),
          CONSTRAINT fk_pii_pi FOREIGN KEY (proforma_invoice_id) REFERENCES proforma_invoices(id) ON DELETE CASCADE,
          CONSTRAINT fk_pii_ps FOREIGN KEY (product_service_id) REFERENCES products_services(id)
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !String(e.message || '').includes('already exists')) throw e;
    }

    console.log('Adding proforma_invoices.due_date...');
    try {
      await db.sequelize.query(`ALTER TABLE proforma_invoices ADD COLUMN due_date DATE NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }

    console.log('Creating tax_invoices tables...');
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS tax_invoices (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          proforma_invoice_id INT NOT NULL,
          tax_invoice_number VARCHAR(50) NOT NULL,
          invoice_date DATE NOT NULL,
          due_date DATE NULL,
          currency VARCHAR(10) DEFAULT 'AED',
          subtotal DECIMAL(15,2) NOT NULL DEFAULT 0,
          vat_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
          vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          total DECIMAL(15,2) NOT NULL DEFAULT 0,
          payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid',
          payment_method VARCHAR(255) NULL,
          reference_no VARCHAR(255) NULL,
          attachment_path VARCHAR(500) NULL,
          remarks TEXT NULL,
          created_by INT NOT NULL,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          INDEX idx_ti_tenant (tenant_id),
          UNIQUE KEY uk_ti_proforma (proforma_invoice_id),
          UNIQUE KEY uk_tenant_tax_number (tenant_id, tax_invoice_number),
          INDEX idx_ti_payment (payment_status),
          CONSTRAINT fk_ti_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
          CONSTRAINT fk_ti_proforma FOREIGN KEY (proforma_invoice_id) REFERENCES proforma_invoices(id),
          CONSTRAINT fk_ti_user FOREIGN KEY (created_by) REFERENCES users(id)
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !String(e.message || '').includes('already exists')) throw e;
    }
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS tax_invoice_items (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tax_invoice_id INT NOT NULL,
          product_service_id INT NULL,
          description TEXT NULL,
          quantity DECIMAL(15,4) NOT NULL DEFAULT 1,
          unit_price DECIMAL(15,2) NOT NULL DEFAULT 0,
          line_total DECIMAL(15,2) NOT NULL DEFAULT 0,
          unit_of_measure VARCHAR(100) NULL,
          sort_order INT DEFAULT 0,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          INDEX idx_tii_ti (tax_invoice_id),
          CONSTRAINT fk_tii_ti FOREIGN KEY (tax_invoice_id) REFERENCES tax_invoices(id) ON DELETE CASCADE,
          CONSTRAINT fk_tii_ps FOREIGN KEY (product_service_id) REFERENCES products_services(id)
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !String(e.message || '').includes('already exists')) throw e;
    }

    console.log('Accounts: work_order_task_expenses approval columns + expenses ledger...');
    try {
      await db.sequelize.query(`
        ALTER TABLE work_order_task_expenses ADD COLUMN accounts_status VARCHAR(20) NOT NULL DEFAULT 'pending'
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE work_order_task_expenses ADD COLUMN accounts_approved_at DATETIME NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`
        ALTER TABLE work_order_task_expenses ADD COLUMN accounts_approved_by INT NULL,
        ADD CONSTRAINT fk_wote_accounts_user FOREIGN KEY (accounts_approved_by) REFERENCES users(id)
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS expenses (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          work_order_task_expense_id INT NOT NULL,
          category VARCHAR(100) NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          expense_date DATE NOT NULL,
          paid_to VARCHAR(255) NULL,
          payment_method VARCHAR(255) NULL,
          notes TEXT NULL,
          reference VARCHAR(255) NULL,
          reference_id VARCHAR(255) NULL,
          created_by INT NULL,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          INDEX idx_exp_tenant (tenant_id),
          INDEX idx_exp_date (expense_date),
          INDEX idx_exp_category (category),
          UNIQUE KEY uk_exp_task_line (work_order_task_expense_id),
          CONSTRAINT fk_exp_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
          CONSTRAINT fk_exp_wote FOREIGN KEY (work_order_task_expense_id) REFERENCES work_order_task_expenses(id),
          CONSTRAINT fk_exp_user FOREIGN KEY (created_by) REFERENCES users(id)
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e) && !String(e.message || '').includes('already exists')) throw e;
    }

    console.log('Expenses: nullable work_order_task_expense_id for manual ledger rows...');
    try {
      await db.sequelize.query(`ALTER TABLE expenses DROP FOREIGN KEY fk_exp_wote`);
    } catch (e) {
      const m = String(e.message || '');
      if (!m.includes('Unknown') && !m.includes("doesn't exist") && !m.includes('check that it exists')) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses DROP INDEX uk_exp_task_line`);
    } catch (e) {
      const m = String(e.message || '');
      if (!m.includes('Unknown') && !m.includes("doesn't exist") && !m.includes('check that it exists')) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses MODIFY work_order_task_expense_id INT NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`
        ALTER TABLE expenses ADD CONSTRAINT fk_exp_wote
        FOREIGN KEY (work_order_task_expense_id) REFERENCES work_order_task_expenses(id)
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses ADD UNIQUE KEY uk_exp_task_line (work_order_task_expense_id)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }

    console.log('Normalizing reference codes to numeric primary keys (leads, deals, companies, suppliers, contacts)...');
    try {
      await db.sequelize.query(`UPDATE leads SET lead_number = CAST(id AS CHAR)`);
      await db.sequelize.query(`UPDATE deals SET deal_number = CAST(id AS CHAR) WHERE deleted_at IS NULL`);
      await db.sequelize.query(`UPDATE companies SET company_code = CAST(id AS CHAR) WHERE deleted_at IS NULL`);
      await db.sequelize.query(`UPDATE suppliers SET supplier_code = CAST(id AS CHAR) WHERE deleted_at IS NULL`);
      await db.sequelize.query(`UPDATE contacts SET contact_code = CAST(id AS CHAR) WHERE deleted_at IS NULL`);
      console.log('  Reference codes normalized to id');
    } catch (e) {
      console.warn('  Reference code normalization skipped:', e.message);
    }

    console.log('Adding paid_amount to tax_invoices...');
    try {
      await db.sequelize.query(`ALTER TABLE tax_invoices ADD COLUMN paid_amount DECIMAL(15,2) NULL DEFAULT NULL AFTER total`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }

    console.log('Adding is_rcm_applicable to deals...');
    try {
      await db.sequelize.query(`ALTER TABLE deals ADD COLUMN is_rcm_applicable TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Reverse Charge Mechanism: VAT paid to government by buyer, excluded from purchase documents'`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }

    console.log('ERP billing: expenses payment + purchase_orders payable columns...');
    try {
      await db.sequelize.query(
        `ALTER TABLE expenses ADD COLUMN payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid'`
      );
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses ADD COLUMN paid_amount DECIMAL(15,2) NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses ADD COLUMN paid_at DATE NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses ADD INDEX idx_exp_payment_status (payment_status)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(
        `UPDATE expenses SET payment_status = 'paid', paid_amount = amount WHERE paid_amount IS NULL AND payment_status = 'unpaid'`
      );
    } catch (e) {
      console.warn('  expense payment backfill:', e.message);
    }

    try {
      await db.sequelize.query(
        `ALTER TABLE purchase_orders ADD COLUMN payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid'`
      );
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN paid_amount DECIMAL(15,2) NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN due_date DATE NULL`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD INDEX idx_po_payment (payment_status)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }

    // ── Operations Manager role ──────────────────────────────────────────────
    // Permissions: operations.* (work orders) + deals.read (view-only deals)
    console.log('Ensuring operations_manager role exists...');
    {
      const [[omRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'operations_manager' AND tenant_id IS NULL LIMIT 1`);
      if (!omRow?.id) {
        await db.sequelize.query(`
          INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
          VALUES (NULL, 'operations_manager', 'Operations Manager', 'Full access to Operations (work orders); view-only deals', 1, 'active', NOW(), NOW())
        `);
        const [[newOm]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'operations_manager' AND tenant_id IS NULL LIMIT 1`);
        if (newOm?.id) {
          const [opsPerms] = await db.sequelize.query(`SELECT id FROM permissions WHERE name LIKE 'operations.%'`);
          for (const p of opsPerms) {
            await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [newOm.id, p.id] });
          }
          const [[dealRead]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'deals.read' LIMIT 1`);
          if (dealRead?.id) {
            await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [newOm.id, dealRead.id] });
          }
          console.log('  Created operations_manager role');
        }
      } else {
        console.log('  operations_manager role already exists');
      }
    }

    // ── Accounts role ────────────────────────────────────────────────────────
    // Permissions: deals.read (view-only) + accounting.* for invoices/expenses/receivables/payables
    console.log('Ensuring accounts role exists...');
    {
      const [[acRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'accounts' AND tenant_id IS NULL LIMIT 1`);
      if (!acRow?.id) {
        await db.sequelize.query(`
          INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
          VALUES (NULL, 'accounts', 'Accounts', 'Full access to Accounts (invoices, receivables, payables, expenses); view-only deals', 1, 'active', NOW(), NOW())
        `);
        const [[newAc]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'accounts' AND tenant_id IS NULL LIMIT 1`);
        if (newAc?.id) {
          const [[dealRead]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'deals.read' LIMIT 1`);
          if (dealRead?.id) {
            await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [newAc.id, dealRead.id] });
          }
          console.log('  Created accounts role');
        }
      } else {
        console.log('  accounts role already exists');
      }
    }

    // ── deal_items FK constraint (ON DELETE CASCADE) ─────────────────────────
    console.log('Ensuring deal_items FK constraint...');
    try {
      await db.sequelize.query(`
        ALTER TABLE deal_items
          ADD CONSTRAINT fk_deal_items_deal
          FOREIGN KEY (deal_id) REFERENCES deals(id) ON DELETE CASCADE ON UPDATE CASCADE
      `);
      console.log('  Added FK constraint on deal_items.deal_id');
    } catch (e) {
      if (isDuplicateSchemaError(e) || e.message?.includes('Duplicate key name') || e.message?.includes('fk_deal_items_deal')) {
        console.log('  FK constraint already exists');
      } else {
        throw e;
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ACCOUNTING MODULE — GL / JOURNAL / REPORTS
    // ═══════════════════════════════════════════════════════════════════════

    console.log('Creating fiscal_years table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS fiscal_years (
        id         INT NOT NULL AUTO_INCREMENT,
        tenant_id  INT NOT NULL,
        name       VARCHAR(50) NOT NULL,
        start_date DATE NOT NULL,
        end_date   DATE NOT NULL,
        status     VARCHAR(20) NOT NULL DEFAULT 'open',
        created_by INT NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (id),
        KEY idx_fy_tenant (tenant_id),
        CONSTRAINT fk_fy_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Creating accounting_periods table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS accounting_periods (
        id             INT NOT NULL AUTO_INCREMENT,
        tenant_id      INT NOT NULL,
        fiscal_year_id INT NOT NULL,
        period_number  INT NOT NULL,
        name           VARCHAR(30) NOT NULL,
        start_date     DATE NOT NULL,
        end_date       DATE NOT NULL,
        status         VARCHAR(20) NOT NULL DEFAULT 'open',
        closed_by      INT DEFAULT NULL,
        closed_at      DATETIME DEFAULT NULL,
        created_at     DATETIME NOT NULL,
        updated_at     DATETIME NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_ap_fy_period (tenant_id, fiscal_year_id, period_number),
        CONSTRAINT fk_ap_fy FOREIGN KEY (fiscal_year_id) REFERENCES fiscal_years(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Creating chart_of_accounts table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS chart_of_accounts (
        id             INT NOT NULL AUTO_INCREMENT,
        tenant_id      INT NOT NULL,
        code           VARCHAR(20) NOT NULL,
        name           VARCHAR(150) NOT NULL,
        type           VARCHAR(20) NOT NULL,
        sub_type       VARCHAR(40) DEFAULT NULL,
        normal_balance VARCHAR(6) NOT NULL,
        is_group       TINYINT(1) NOT NULL DEFAULT 0,
        parent_id      INT DEFAULT NULL,
        is_system      TINYINT(1) NOT NULL DEFAULT 0,
        is_active      TINYINT(1) NOT NULL DEFAULT 1,
        description    TEXT DEFAULT NULL,
        sort_order     INT DEFAULT 0,
        created_at     DATETIME NOT NULL,
        updated_at     DATETIME NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_coa_tenant_code (tenant_id, code),
        KEY idx_coa_tenant (tenant_id),
        KEY idx_coa_type (type),
        CONSTRAINT fk_coa_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
        CONSTRAINT fk_coa_parent FOREIGN KEY (parent_id) REFERENCES chart_of_accounts(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Creating journal_entries table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS journal_entries (
        id             INT NOT NULL AUTO_INCREMENT,
        tenant_id      INT NOT NULL,
        entry_number   VARCHAR(30) NOT NULL,
        entry_date     DATE NOT NULL,
        description    VARCHAR(500) NOT NULL,
        source_type    VARCHAR(40) NOT NULL,
        source_id      INT DEFAULT NULL,
        status         VARCHAR(20) NOT NULL DEFAULT 'posted',
        auto_reverse   TINYINT(1) NOT NULL DEFAULT 0,
        reverse_date   DATE DEFAULT NULL,
        reversed_by_id INT DEFAULT NULL,
        voided_at      DATETIME DEFAULT NULL,
        voided_by      INT DEFAULT NULL,
        paid_to        VARCHAR(255) DEFAULT NULL,
        received_from  VARCHAR(255) DEFAULT NULL,
        created_by     INT NOT NULL,
        created_at     DATETIME NOT NULL,
        updated_at     DATETIME NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_je_tenant_number (tenant_id, entry_number),
        KEY idx_je_entry_date (entry_date),
        KEY idx_je_source (source_type, source_id),
        KEY idx_je_status (status),
        CONSTRAINT fk_je_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
        CONSTRAINT fk_je_created_by FOREIGN KEY (created_by) REFERENCES users(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Creating journal_entry_lines table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS journal_entry_lines (
        id               INT NOT NULL AUTO_INCREMENT,
        journal_entry_id INT NOT NULL,
        account_id       INT NOT NULL,
        debit            DECIMAL(15,2) NOT NULL DEFAULT 0.00,
        credit           DECIMAL(15,2) NOT NULL DEFAULT 0.00,
        description      VARCHAR(500) DEFAULT NULL,
        sort_order       INT DEFAULT 0,
        created_at       DATETIME NOT NULL,
        updated_at       DATETIME NOT NULL,
        PRIMARY KEY (id),
        KEY idx_jel_je (journal_entry_id),
        KEY idx_jel_account (account_id),
        CONSTRAINT fk_jel_je FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id) ON DELETE CASCADE,
        CONSTRAINT fk_jel_account FOREIGN KEY (account_id) REFERENCES chart_of_accounts(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Adding journal entry counterparty columns...');
    for (const col of [
      ['paid_to', 'VARCHAR(255) NULL'],
      ['received_from', 'VARCHAR(255) NULL'],
    ]) {
      try {
        await db.sequelize.query(`ALTER TABLE journal_entries ADD COLUMN ${col[0]} ${col[1]}`);
        console.log(`  Added ${col[0]} to journal_entries`);
      } catch (e) {
        if (isDuplicateSchemaError(e)) console.log(`  ${col[0]} already present in journal_entries`);
        else throw e;
      }
    }

    console.log('Adding deleted_at (paranoid) to accounting tables...');
    for (const tbl of ['fiscal_years', 'accounting_periods', 'chart_of_accounts', 'journal_entries', 'journal_entry_lines']) {
      try {
        await db.sequelize.query(`ALTER TABLE \`${tbl}\` ADD COLUMN deleted_at DATETIME DEFAULT NULL`);
        console.log(`  Added deleted_at to ${tbl}`);
      } catch (e) {
        if (isDuplicateSchemaError(e)) console.log(`  deleted_at already present in ${tbl}`);
        else throw e;
      }
    }

    console.log('Assigning permissions to accounts role...');
    const [[accountsRole]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'accounts' LIMIT 1`);
    if (accountsRole) {
      // Permissions the accounts role needs — match by name prefix or exact name
      const namePrefixes = ['accounting.', 'reports.'];
      const exactNames = [
        'deals.read', 'leads.read', 'companies.read', 'suppliers.read',
        'contacts.read', 'dashboard.read',
      ];
      const prefixConditions = namePrefixes.map(() => 'name LIKE ?').join(' OR ');
      const exactConditions = exactNames.map(() => 'name = ?').join(' OR ');
      const [permRows] = await db.sequelize.query(
        `SELECT id FROM permissions WHERE (${prefixConditions}) OR (${exactConditions})`,
        { replacements: [...namePrefixes.map((p) => `${p}%`), ...exactNames] }
      );
      let added = 0;
      for (const perm of permRows) {
        try {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [accountsRole.id, perm.id] }
          );
          added++;
        } catch (e) { /* ignore duplicate */ }
      }
      console.log(`  Assigned ${added} permissions to accounts role`);
    } else {
      console.log('  accounts role not found — skipping');
    }

    console.log('ERP enhancements: inspection priority/accept-reject, expense evidence, notifications...');
    for (const col of [
      `ALTER TABLE deal_inspection_requests ADD COLUMN priority ENUM('critical','high','medium','low') NOT NULL DEFAULT 'medium'`,
      `ALTER TABLE deal_inspection_requests ADD COLUMN response_status ENUM('pending','accepted','rejected') NOT NULL DEFAULT 'pending'`,
      `ALTER TABLE deal_inspection_requests ADD COLUMN rejection_reason TEXT NULL`,
      `ALTER TABLE deal_inspection_requests ADD COLUMN responded_by INT NULL`,
      `ALTER TABLE deal_inspection_requests ADD COLUMN responded_at DATETIME NULL`,
      `ALTER TABLE work_order_task_expenses ADD COLUMN evidence_path VARCHAR(500) NULL`,
      `ALTER TABLE work_order_task_expenses ADD COLUMN evidence_file_name VARCHAR(255) NULL`,
      `ALTER TABLE work_order_task_expenses ADD COLUMN rejection_reason TEXT NULL`,
    ]) {
      try {
        await db.sequelize.query(col);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
      }
    }
    try {
      await db.sequelize.query(`
        ALTER TABLE deal_inspection_requests
        ADD CONSTRAINT fk_insp_responded_by FOREIGN KEY (responded_by) REFERENCES users(id)
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
    }
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        type VARCHAR(50) NOT NULL,
        title VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        entity_type VARCHAR(50) NULL,
        entity_id INT NULL,
        is_read TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_notif_tenant_user_read (tenant_id, user_id, is_read),
        KEY idx_notif_tenant_user_created (tenant_id, user_id, created_at),
        CONSTRAINT fk_notif_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
        CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Batch 3: purchase bill columns, permission fixes...');
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN work_order_id INT NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  work_order_id:', e.message); }
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN document_type VARCHAR(20) NOT NULL DEFAULT 'quotation'`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  document_type:', e.message); }
    try {
      await db.sequelize.query(`
        ALTER TABLE purchase_orders ADD CONSTRAINT fk_po_work_order FOREIGN KEY (work_order_id) REFERENCES work_orders(id)
      `);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  fk_po_work_order:', e.message); }

    try {
      await db.sequelize.query(`
        INSERT INTO permissions (name, display_name, module, action, description)
        VALUES ('leads.approve', 'Approve Leads', 'leads', 'approve', 'Permission to approve leads')
      `);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  leads.approve:', e.message); }

    const inspUpdateRoles = ['sales_manager', 'sales', 'inspection_team', 'operations_manager', 'admin', 'tenant_admin'];
    const [[inspUpdatePerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'inspection_requests.update' LIMIT 1`);
    if (inspUpdatePerm?.id) {
      for (const roleName of inspUpdateRoles) {
        const [[roleRow]] = await db.sequelize.query(
          `SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`,
          { replacements: [roleName] }
        );
        if (roleRow?.id) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [roleRow.id, inspUpdatePerm.id] }
          );
        }
      }
      console.log('  Backfilled inspection_requests.update to roles');
    }

    const [[leadsApprovePerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'leads.approve' LIMIT 1`);
    if (leadsApprovePerm?.id) {
      for (const roleName of ['sales_manager', 'admin', 'tenant_admin']) {
        const [[roleRow]] = await db.sequelize.query(
          `SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`,
          { replacements: [roleName] }
        );
        if (roleRow?.id) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [roleRow.id, leadsApprovePerm.id] }
          );
        }
      }
      console.log('  Backfilled leads.approve to sales_manager');
    }

    console.log('Granting supplier access to sales and sales_manager (all role rows)...');
    const [supplierPerms] = await db.sequelize.query(
      `SELECT id FROM permissions WHERE name IN ('suppliers.read', 'suppliers.create', 'suppliers.update')`
    );
    const [salesRoles] = await db.sequelize.query(
      `SELECT id, name, tenant_id FROM roles WHERE name IN ('sales', 'sales_manager')`
    );
    for (const roleRow of salesRoles || []) {
      for (const p of supplierPerms || []) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [roleRow.id, p.id] }
        );
      }
    }
    console.log(`  suppliers.read/create/update granted to ${(salesRoles || []).length} sales/sales_manager role(s)`);

    await db.sequelize.query(`
      DELETE rp FROM role_permissions rp
      INNER JOIN permissions p ON p.id = rp.permission_id
      INNER JOIN roles r ON r.id = rp.role_id
      WHERE r.name = 'accounts' AND p.name IN ('deals.create', 'deals.update', 'deals.delete', 'deals.approve')
    `);
    const [[dealsReadPerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'deals.read' LIMIT 1`);
    const [[accountsRoleRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'accounts' AND tenant_id IS NULL LIMIT 1`);
    if (accountsRoleRow?.id && dealsReadPerm?.id) {
      await db.sequelize.query(
        `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
        { replacements: [accountsRoleRow.id, dealsReadPerm.id] }
      );
    }
    console.log('  Accounts role: deals view-only enforced');

    console.log('Granting companies.read and suppliers.read to accounts (all role rows)...');
    const [accountsRoleRows] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'accounts'`);
    const [accountsMasterRead] = await db.sequelize.query(
      `SELECT id FROM permissions WHERE name IN ('companies.read', 'suppliers.read')`
    );
    for (const roleRow of accountsRoleRows || []) {
      for (const p of accountsMasterRead || []) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [roleRow.id, p.id] }
        );
      }
    }
    console.log(`  accounts granted companies.read + suppliers.read on ${(accountsRoleRows || []).length} role row(s)`);

    await db.sequelize.query(`
      DELETE rp FROM role_permissions rp
      INNER JOIN permissions p ON p.id = rp.permission_id
      INNER JOIN roles r ON r.id = rp.role_id
      WHERE r.name = 'operations_manager' AND p.name IN (
        'deals.create', 'deals.update', 'deals.delete', 'deals.approve',
        'quotations.create', 'quotations.update', 'quotations.delete', 'quotations.approve',
        'purchase_orders.create', 'purchase_orders.update', 'purchase_orders.delete', 'purchase_orders.approve'
      )
    `);
    await db.sequelize.query(`
      DELETE rp FROM role_permissions rp
      INNER JOIN permissions p ON p.id = rp.permission_id
      INNER JOIN roles r ON r.id = rp.role_id
      WHERE r.name IN ('operations_manager', 'operations', 'Operations Team')
        AND (p.name LIKE 'accounting.%' OR p.name IN ('reports.read', 'invoices.generate'))
    `);
    console.log('  Operations roles: accounting / financial reports / invoice generation permissions removed');
    await db.sequelize.query(`
      DELETE rp FROM role_permissions rp
      INNER JOIN permissions p ON p.id = rp.permission_id
      INNER JOIN roles r ON r.id = rp.role_id
      WHERE r.name IN ('operations_manager', 'operations', 'Operations Team')
        AND p.name LIKE 'certificates.%'
    `);
    console.log('  Operations roles: certificate permissions removed');
    await db.sequelize.query(`
      DELETE rp FROM role_permissions rp
      INNER JOIN permissions p ON p.id = rp.permission_id
      INNER JOIN roles r ON r.id = rp.role_id
      WHERE r.name IN ('sales', 'sales_executive', 'sales_manager')
        AND p.name IN ('outbound.read', 'outbound.update')
    `);
    console.log('  Sales roles: outbound.read / outbound.update removed');
    const [[omRoleRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'operations_manager' AND tenant_id IS NULL LIMIT 1`);
    if (omRoleRow?.id) {
      const [opsPerms] = await db.sequelize.query(`SELECT id FROM permissions WHERE name LIKE 'operations.%'`);
      for (const p of opsPerms) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [omRoleRow.id, p.id] }
        );
      }
      if (dealsReadPerm?.id) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [omRoleRow.id, dealsReadPerm.id] }
        );
      }
      const [omReadPerms] = await db.sequelize.query(
        `SELECT id FROM permissions WHERE name IN ('quotations.read', 'purchase_orders.read', 'inspection_reports.read')`
      );
      for (const p of omReadPerms || []) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [omRoleRow.id, p.id] }
        );
      }
      console.log('  Operations Manager role: operations.* + deals.read + quotation/PO read (no write)');
    }

    console.log('Backfill operations_manager read permissions on all role rows...');
    const [omRoleRowsAll] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'operations_manager'`);
    const [omExtraRead] = await db.sequelize.query(
      `SELECT id FROM permissions WHERE name IN ('quotations.read', 'purchase_orders.read', 'inspection_reports.read', 'deals.read')`
    );
    for (const roleRow of omRoleRowsAll || []) {
      for (const p of omExtraRead || []) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [roleRow.id, p.id] }
        );
      }
    }
    console.log(`  operations_manager read perms synced on ${(omRoleRowsAll || []).length} role row(s)`);

    console.log('Backfill inspection request status where report exists...');
    const [backfillResult] = await db.sequelize.query(`
      UPDATE deal_inspection_requests dir
      INNER JOIN deal_inspection_reports dr ON dr.deal_id = dir.deal_id
      SET dir.status = 'report_submitted'
      WHERE dir.status IS NULL OR dir.status != 'report_submitted'
    `);
    console.log(`  Updated ${backfillResult?.affectedRows ?? 0} inspection request(s)`);

    console.log('Creating payment_transactions table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS payment_transactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        source_type VARCHAR(20) NOT NULL COMMENT 'receivable|payable|expense',
        source_id INT NOT NULL,
        amount DECIMAL(15,2) NOT NULL,
        payment_method VARCHAR(255) NULL,
        payment_account_id INT NULL,
        reference_no VARCHAR(255) NULL,
        paid_to VARCHAR(255) NULL,
        received_from VARCHAR(255) NULL,
        notes TEXT NULL,
        paid_at DATE NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_tenant (tenant_id),
        INDEX idx_source (source_type, source_id),
        INDEX idx_paid_at (paid_at)
      )
    `);

    console.log('Creating GRN tables...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS grns (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        grn_number VARCHAR(50) NOT NULL,
        work_order_id INT NULL,
        deal_id INT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'new',
        notes TEXT NULL,
        created_by INT NULL,
        approved_by INT NULL,
        approved_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_grn_tenant (tenant_id),
        INDEX idx_grn_number (grn_number),
        INDEX idx_grn_wo (work_order_id)
      )
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS grn_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        grn_id INT NOT NULL,
        item_name VARCHAR(255) NOT NULL,
        material_type_id INT NULL,
        quantity DECIMAL(15,2) NOT NULL DEFAULT 0,
        unit_of_measure VARCHAR(20) DEFAULT 'kg',
        notes TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_grn_items_grn (grn_id)
      )
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS grn_images (
        id INT AUTO_INCREMENT PRIMARY KEY,
        grn_id INT NOT NULL,
        image_url VARCHAR(500) NOT NULL,
        original_name VARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_grn_images_grn (grn_id)
      )
    `);

    console.log('Adding deal collection fields...');
    try {
      await db.sequelize.query(`ALTER TABLE deals ADD COLUMN pickup_location VARCHAR(500) NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_location:', e.message); }
    try {
      await db.sequelize.query(`ALTER TABLE deals ADD COLUMN pickup_contact_name VARCHAR(255) NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_contact_name:', e.message); }
    try {
      await db.sequelize.query(`ALTER TABLE deals ADD COLUMN pickup_contact_number VARCHAR(50) NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_contact_number:', e.message); }

    console.log('Ensuring deal_location_tokens table exists...');
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS deal_location_tokens (
          id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
          token VARCHAR(64) NOT NULL,
          deal_id INT NOT NULL,
          tenant_id INT NOT NULL,
          expires_at DATETIME NOT NULL,
          used_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_deal_location_tokens_token (token),
          INDEX idx_deal_location_tokens_deal (deal_id),
          CONSTRAINT fk_deal_location_tokens_deal FOREIGN KEY (deal_id) REFERENCES deals(id) ON DELETE CASCADE
        )
      `);
      console.log('  deal_location_tokens table ready');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  deal_location_tokens:', e.message);
    }

    console.log('Seeding driver role...');
    await db.sequelize.query(`
      INSERT INTO roles (tenant_id, name, display_name, description, is_system_role, status, created_at, updated_at)
      SELECT NULL, 'driver', 'Driver', 'Pickup and delivery driver', 1, 'active', NOW(), NOW()
      FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = 'driver' AND tenant_id IS NULL)
    `);
    const [[driverRole]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'driver' AND tenant_id IS NULL LIMIT 1`);
    if (driverRole?.id) {
      for (const permName of ['operations.read']) {
        const [[perm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = ? LIMIT 1`, { replacements: [permName] });
        if (perm?.id) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [driverRole.id, perm.id] }
          );
        }
      }
      console.log('  Driver role seeded with operations.read (no deals access)');
    }

    console.log('Strip deals.read from driver role (pickup-only access)...');
    await db.sequelize.query(`
      DELETE rp FROM role_permissions rp
      INNER JOIN permissions p ON p.id = rp.permission_id
      INNER JOIN roles r ON r.id = rp.role_id
      WHERE r.name = 'driver' AND p.name = 'deals.read'
    `);
    console.log('  driver role: deals.read removed');

    console.log('Backfill operations_manager users.read for task assignment...');
    const [[omRoleForUsers]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'operations_manager' AND tenant_id IS NULL LIMIT 1`);
    const [[usersReadPermOm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'users.read' LIMIT 1`);
    if (omRoleForUsers?.id && usersReadPermOm?.id) {
      await db.sequelize.query(
        `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
        { replacements: [omRoleForUsers.id, usersReadPermOm.id] }
      );
      console.log('  operations_manager granted users.read');
    }

    console.log('Seeding GRN permissions...');
    const grnPerms = [
      ['grn.read',   'Read GRN',   'grn', 'read',   'View goods received notes'],
      ['grn.create', 'Create GRN', 'grn', 'create', 'Create goods received notes'],
      ['grn.update', 'Update GRN', 'grn', 'update', 'Update / approve goods received notes'],
    ];
    for (const [name, displayName, mod, act, desc] of grnPerms) {
      try {
        await db.sequelize.query(
          `INSERT IGNORE INTO permissions (name, display_name, module, action, description) VALUES (?, ?, ?, ?, ?)`,
          { replacements: [name, displayName, mod, act, desc] }
        );
      } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  grn perm:', e.message); }
    }

    console.log('Assigning GRN permissions to operations_manager, admin, tenant_admin...');
    const grnPermRoles = ['operations_manager', 'admin', 'tenant_admin'];
    const [grnPermRows] = await db.sequelize.query(`SELECT id FROM permissions WHERE name LIKE 'grn.%'`);
    for (const roleName of grnPermRoles) {
      const [[roleRow]] = await db.sequelize.query(
        `SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`,
        { replacements: [roleName] }
      );
      if (roleRow?.id) {
        for (const p of grnPermRows) {
          try {
            await db.sequelize.query(
              `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
              { replacements: [roleRow.id, p.id] }
            );
          } catch (e) { /* ignore */ }
        }
        console.log(`  Assigned grn.* to ${roleName}`);
      }
    }

    // grn.read for inspection_team and driver (read-only view)
    for (const roleName of ['inspection_team', 'driver', 'sales', 'sales_manager']) {
      const [[roleRow]] = await db.sequelize.query(
        `SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`,
        { replacements: [roleName] }
      );
      const [[grnRead]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'grn.read' LIMIT 1`);
      if (roleRow?.id && grnRead?.id) {
        try {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [roleRow.id, grnRead.id] }
          );
        } catch (e) { /* ignore */ }
      }
    }
    console.log('  grn.read assigned to inspection_team, driver, sales, sales_manager');

    console.log('Ensuring all admin/tenant_admin roles have ALL permissions...');
    {
      const [adminRolesAll] = await db.sequelize.query(`SELECT id, name FROM roles WHERE name IN ('admin', 'tenant_admin')`);
      const [allPermsAll] = await db.sequelize.query(`SELECT id FROM permissions`);
      for (const role of adminRolesAll) {
        for (const perm of allPermsAll) {
          try {
            await db.sequelize.query(
              `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
              { replacements: [role.id, perm.id] }
            );
          } catch (e) { /* ignore */ }
        }
        console.log(`  Re-synced all ${allPermsAll.length} permissions to ${role.name}`);
      }
    }

    console.log('Adding sort_order to work_order_tasks for drag-and-drop reordering...');
    try {
      await db.sequelize.query(`ALTER TABLE work_order_tasks ADD COLUMN sort_order INT NOT NULL DEFAULT 0`);
      console.log('  Added sort_order column');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  sort_order column already exists');
    }
    try {
      await db.sequelize.query(`UPDATE work_order_tasks SET sort_order = id WHERE sort_order = 0`);
      console.log('  Initialised sort_order from id for existing rows');
    } catch (e) {
      console.warn('  Could not initialise sort_order:', e.message);
    }

    console.log('GRN images: link to line items...');
    try {
      await db.sequelize.query(`ALTER TABLE grn_images ADD COLUMN grn_item_id INT NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  grn_item_id:', e.message); }
    try {
      await db.sequelize.query(`
        UPDATE grn_images gi
        INNER JOIN (SELECT grn_id, MIN(id) AS first_item_id FROM grn_items GROUP BY grn_id) x ON x.grn_id = gi.grn_id
        SET gi.grn_item_id = x.first_item_id
        WHERE gi.grn_item_id IS NULL AND gi.grn_id IS NOT NULL
      `);
    } catch (e) { console.warn('  migrate grn images:', e.message); }
    try {
      await db.sequelize.query(`DELETE FROM grn_images WHERE grn_item_id IS NULL`);
    } catch (e) { /* ignore */ }
    try {
      await db.sequelize.query(`ALTER TABLE grn_images DROP COLUMN grn_id`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  drop grn_id:', e.message); }
    try {
      await db.sequelize.query(`
        ALTER TABLE grn_images MODIFY grn_item_id INT NOT NULL,
        ADD CONSTRAINT fk_grn_images_item FOREIGN KEY (grn_item_id) REFERENCES grn_items(id) ON DELETE CASCADE
      `);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  fk grn_item_id:', e.message); }

    console.log('Renaming draft status to new...');
    try {
      await db.sequelize.query(`UPDATE grns SET status = 'new' WHERE status = 'draft'`);
      await db.sequelize.query(`ALTER TABLE grns MODIFY COLUMN status VARCHAR(20) NOT NULL DEFAULT 'new'`);
    } catch (e) { console.warn('  grns status:', e.message); }
    try {
      await db.sequelize.query(`
        ALTER TABLE work_orders MODIFY COLUMN status
        ENUM('draft','new','in_progress','completed','cancelled') NOT NULL DEFAULT 'draft'
      `);
      await db.sequelize.query(`UPDATE work_orders SET status = 'new' WHERE status = 'draft'`);
      await db.sequelize.query(`
        ALTER TABLE work_orders MODIFY COLUMN status
        ENUM('new','in_progress','completed','cancelled') NOT NULL DEFAULT 'new'
      `);
    } catch (e) { console.warn('  work_orders status:', e.message); }
    try {
      await db.sequelize.query(`UPDATE purchase_orders SET status = 'new' WHERE status = 'draft'`);
      await db.sequelize.query(`ALTER TABLE purchase_orders MODIFY COLUMN status VARCHAR(50) NOT NULL DEFAULT 'new'`);
    } catch (e) { console.warn('  purchase_orders status:', e.message); }
    try {
      await db.sequelize.query(`UPDATE quotations SET status = 'new' WHERE status = 'draft'`);
      await db.sequelize.query(`ALTER TABLE quotations MODIFY COLUMN status VARCHAR(50) NOT NULL DEFAULT 'new'`);
    } catch (e) { console.warn('  quotations status:', e.message); }
    try {
      await db.sequelize.query(`UPDATE deals SET status = 'new' WHERE status = 'draft'`);
    } catch (e) { console.warn('  deals status:', e.message); }
    try {
      await db.sequelize.query(`UPDATE deal_statuses SET value = 'new', display_name = 'New' WHERE value = 'draft'`);
      await db.sequelize.query(`DELETE FROM deal_statuses WHERE value = 'draft'`);
    } catch (e) { console.warn('  deal_statuses:', e.message); }
    try {
      await db.sequelize.query(`UPDATE quotation_statuses SET value = 'new', display_name = 'New' WHERE value = 'draft'`);
      await db.sequelize.query(`DELETE FROM quotation_statuses WHERE value = 'draft'`);
    } catch (e) { console.warn('  quotation_statuses:', e.message); }
    try {
      await db.sequelize.query(`UPDATE purchase_order_statuses SET value = 'new', display_name = 'New' WHERE value = 'draft'`);
      await db.sequelize.query(`DELETE FROM purchase_order_statuses WHERE value = 'draft'`);
    } catch (e) { console.warn('  purchase_order_statuses:', e.message); }

    console.log('Seeding quotations and purchase_orders permissions...');
    try {
      if (await permissionsColumnIsEnum('module')) await db.sequelize.query(`
        ALTER TABLE permissions MODIFY COLUMN module ENUM(
          'users','roles','contacts','companies','suppliers','leads','products','deals',
          'inspection_requests','inspection_reports','quotations','purchase_orders',
          'accounting','reports','operations','grn'
        ) NOT NULL
      `);
    } catch (e) { console.warn('  permissions module enum:', e.message); }

    const qpPerms = [
      ['quotations.read', 'Read Quotations', 'quotations', 'read', 'View service quotations and orders'],
      ['quotations.create', 'Create Quotations', 'quotations', 'create', 'Create service quotations'],
      ['quotations.update', 'Update Quotations', 'quotations', 'update', 'Update service quotations'],
      ['quotations.delete', 'Delete Quotations', 'quotations', 'delete', 'Delete service quotations'],
      ['purchase_orders.read', 'Read Purchase Orders', 'purchase_orders', 'read', 'View purchase orders and PO quotations'],
      ['purchase_orders.create', 'Create Purchase Orders', 'purchase_orders', 'create', 'Create purchase orders'],
      ['purchase_orders.update', 'Update Purchase Orders', 'purchase_orders', 'update', 'Update purchase orders'],
      ['purchase_orders.delete', 'Delete Purchase Orders', 'purchase_orders', 'delete', 'Delete purchase orders'],
    ];
    for (const [name, displayName, mod, act, desc] of qpPerms) {
      try {
        await db.sequelize.query(
          `INSERT IGNORE INTO permissions (name, display_name, module, action, description) VALUES (?, ?, ?, ?, ?)`,
          { replacements: [name, displayName, mod, act, desc] }
        );
      } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  qp perm:', e.message); }
    }

    console.log('Assigning quotations/purchase_orders permissions...');
    const [[accountsRoleQp]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'accounts' AND tenant_id IS NULL LIMIT 1`);
    if (accountsRoleQp?.id) {
      const [accountsQpPerms] = await db.sequelize.query(
        `SELECT id FROM permissions WHERE name IN ('quotations.read', 'purchase_orders.read')`
      );
      for (const p of accountsQpPerms) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [accountsRoleQp.id, p.id] }
        );
      }
      console.log('  accounts granted quotations.read + purchase_orders.read');
    }
    for (const roleName of ['sales', 'sales_manager', 'admin', 'tenant_admin']) {
      const [[roleRow]] = await db.sequelize.query(
        `SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`,
        { replacements: [roleName] }
      );
      if (!roleRow?.id) continue;
      const [allQpPerms] = await db.sequelize.query(
        `SELECT id FROM permissions WHERE name LIKE 'quotations.%' OR name LIKE 'purchase_orders.%'`
      );
      for (const p of allQpPerms) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          { replacements: [roleRow.id, p.id] }
        );
      }
      console.log(`  ${roleName} granted quotations.* + purchase_orders.*`);
    }

    console.log('Adding work_orders.quotation_id (one work order per service quotation)...');
    try {
      await db.sequelize.query(`
        ALTER TABLE work_orders
        ADD COLUMN quotation_id INT NULL COMMENT 'Service quotation this work order was created from'
        AFTER deal_id
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  work_orders.quotation_id add:', e.message);
    }
    try {
      await db.sequelize.query(`
        ALTER TABLE work_orders
        ADD CONSTRAINT fk_work_orders_quotation FOREIGN KEY (quotation_id) REFERENCES quotations(id)
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  fk_work_orders_quotation:', e.message);
    }
    try {
      await db.sequelize.query(`CREATE UNIQUE INDEX uk_work_orders_quotation ON work_orders (quotation_id)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  uk_work_orders_quotation:', e.message);
    }
    console.log('  work_orders.quotation_id ready');

    console.log('Adding work_orders.purchase_order_id (one work order per purchase order)...');
    try {
      await db.sequelize.query(`
        ALTER TABLE work_orders
        ADD COLUMN purchase_order_id INT NULL COMMENT 'Purchase order this work order was created from'
        AFTER quotation_id
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  work_orders.purchase_order_id add:', e.message);
    }
    try {
      await db.sequelize.query(`
        ALTER TABLE work_orders
        ADD CONSTRAINT fk_work_orders_purchase_order FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id)
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  fk_work_orders_purchase_order:', e.message);
    }
    try {
      await db.sequelize.query(`CREATE UNIQUE INDEX uk_work_orders_purchase_order ON work_orders (purchase_order_id)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  uk_work_orders_purchase_order:', e.message);
    }
    console.log('  work_orders.purchase_order_id ready');

    console.log('Creating expense_categories table...');
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS expense_categories (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          name VARCHAR(255) NOT NULL,
          value VARCHAR(100) NOT NULL COMMENT 'Slug stored on expenses.category',
          display_order INT NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uk_expense_categories_tenant_value (tenant_id, value),
          INDEX idx_expense_categories_tenant (tenant_id),
          CONSTRAINT fk_expense_categories_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id)
        )
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  expense_categories table:', e.message);
    }
    try {
      const [tenants] = await db.sequelize.query('SELECT id FROM tenants');
      const defaults = [
        ['Travel', 'travel', 1],
        ['Utility', 'utility', 2],
        ['Fuel', 'fuel', 3],
        ['Materials', 'materials', 4],
        ['Equipment', 'equipment', 5],
        ['Professional services', 'professional', 6],
        ['Other', 'other', 99],
      ];
      for (const tenant of tenants) {
        for (const [name, value, displayOrder] of defaults) {
          await db.sequelize.query(
            `INSERT IGNORE INTO expense_categories (tenant_id, name, value, display_order, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, NOW(), NOW())`,
            { replacements: [tenant.id, name, value, displayOrder] }
          );
        }
      }
      console.log('  expense_categories seeded for tenants');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  expense_categories seed:', e.message);
    }

    console.log('Making deal_wds detail columns nullable (WDS can be filled later)...');
    for (const col of ['ref_no', 'date', 'company_name', 'license_no', 'waste_description', 'container_no']) {
      try {
        await db.sequelize.query(`ALTER TABLE deal_wds MODIFY COLUMN \`${col}\` ${col === 'date' ? 'DATE' : col === 'waste_description' ? 'TEXT' : col === 'company_name' ? 'VARCHAR(255)' : 'VARCHAR(100)'} NULL`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) console.warn(`  deal_wds.${col}:`, e.message);
      }
    }
    console.log('  deal_wds columns allow NULL');

    console.log('Adding lead approval workflow columns and status...');
    try {
      await db.sequelize.query(`
        ALTER TABLE leads MODIFY COLUMN status ENUM('new','contacted','pending_approval','qualified','disqualified','converted') NOT NULL DEFAULT 'new'
      `);
      console.log('  leads.status enum includes pending_approval');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  leads.status enum:', e.message);
    }
    for (const [col, def] of [
      ['approval_requested_at', 'DATETIME NULL'],
      ['approved_by', 'INT NULL'],
      ['approved_at', 'DATETIME NULL'],
    ]) {
      try {
        await db.sequelize.query(`ALTER TABLE leads ADD COLUMN ${col} ${def}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) console.warn(`  leads.${col}:`, e.message);
      }
    }

    console.log('Adding deal approval workflow columns and status...');
    try {
      await db.sequelize.query(`
        ALTER TABLE deals MODIFY COLUMN status ENUM('new','pending_approval','approved','quotation_sent','negotiation','won','lost') NOT NULL DEFAULT 'new'
      `);
      console.log('  deals.status enum includes pending_approval');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  deals.status enum:', e.message);
    }
    for (const [col, def] of [
      ['approval_requested_at', 'DATETIME NULL'],
      ['approved_by', 'INT NULL'],
      ['approved_at', 'DATETIME NULL'],
    ]) {
      try {
        await db.sequelize.query(`ALTER TABLE deals ADD COLUMN ${col} ${def}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) console.warn(`  deals.${col}:`, e.message);
      }
    }

    const [[dealsApprovePerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'deals.approve' LIMIT 1`);
    if (dealsApprovePerm?.id) {
      for (const roleName of ['sales_manager', 'admin', 'tenant_admin']) {
        const [[roleRow]] = await db.sequelize.query(
          `SELECT id FROM roles WHERE name = ? AND (tenant_id IS NULL) LIMIT 1`,
          { replacements: [roleName] }
        );
        if (roleRow?.id) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [roleRow.id, dealsApprovePerm.id] }
          );
        }
      }
      console.log('  Backfilled deals.approve to sales_manager');
    }

    console.log('Adding quotation approval workflow columns and status...');
    for (const [col, def] of [
      ['approval_requested_at', 'DATETIME NULL'],
      ['approved_by', 'INT NULL'],
      ['approved_at', 'DATETIME NULL'],
      ['version', 'INT NOT NULL DEFAULT 1'],
    ]) {
      try {
        await db.sequelize.query(`ALTER TABLE quotations ADD COLUMN ${col} ${def}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) console.warn(`  quotations.${col}:`, e.message);
      }
    }
    try {
      await db.sequelize.query(`
        UPDATE quotations q
        INNER JOIN (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY tenant_id, deal_id ORDER BY id ASC) AS v
          FROM quotations
        ) ranked ON q.id = ranked.id
        SET q.version = ranked.v
      `);
      console.log('  Backfilled quotation version numbers per deal');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  quotations version backfill:', e.message);
    }
    try {
      await db.sequelize.query(`
        INSERT IGNORE INTO quotation_statuses (value, display_name, display_order, is_active, created_at, updated_at)
        VALUES ('pending_approval', 'Pending Approval', 7, 1, NOW(), NOW())
      `);
      console.log('  quotation_statuses includes pending_approval');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  quotation_statuses pending_approval:', e.message);
    }

    try {
      await db.sequelize.query(`
        INSERT INTO permissions (name, display_name, module, action, description)
        VALUES ('quotations.approve', 'Approve Quotations', 'quotations', 'approve', 'Permission to approve service quotations')
      `);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  quotations.approve:', e.message); }

    const [[quotationsApprovePerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'quotations.approve' LIMIT 1`);
    if (quotationsApprovePerm?.id) {
      for (const roleName of ['sales_manager', 'admin', 'tenant_admin']) {
        const [[roleRow]] = await db.sequelize.query(
          `SELECT id FROM roles WHERE name = ? AND (tenant_id IS NULL) LIMIT 1`,
          { replacements: [roleName] }
        );
        if (roleRow?.id) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [roleRow.id, quotationsApprovePerm.id] }
          );
        }
      }
      console.log('  Backfilled quotations.approve to sales_manager');
    }

    console.log('Adding client purchase quotation approval workflow...');
    for (const [col, def] of [
      ['approval_requested_at', 'DATETIME NULL'],
      ['approved_by', 'INT NULL'],
      ['approved_at', 'DATETIME NULL'],
    ]) {
      try {
        await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN ${col} ${def}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) console.warn(`  purchase_orders.${col}:`, e.message);
      }
    }
    try {
      await db.sequelize.query(`
        INSERT IGNORE INTO purchase_order_statuses (value, display_name, display_order, is_active, created_at, updated_at)
        VALUES ('pending_approval', 'Pending Approval', 7, 1, NOW(), NOW())
      `);
      console.log('  purchase_order_statuses includes pending_approval');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  purchase_order_statuses pending_approval:', e.message);
    }

    try {
      await db.sequelize.query(`
        INSERT INTO permissions (name, display_name, module, action, description)
        VALUES ('purchase_orders.approve', 'Approve Purchase Orders', 'purchase_orders', 'approve', 'Permission to approve client purchase quotations')
      `);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  purchase_orders.approve:', e.message); }

    const [[poApprovePerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'purchase_orders.approve' LIMIT 1`);
    if (poApprovePerm?.id) {
      for (const roleName of ['sales_manager', 'admin', 'tenant_admin']) {
        const [[roleRow]] = await db.sequelize.query(
          `SELECT id FROM roles WHERE name = ? AND (tenant_id IS NULL) LIMIT 1`,
          { replacements: [roleName] }
        );
        if (roleRow?.id) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
            { replacements: [roleRow.id, poApprovePerm.id] }
          );
        }
      }
      console.log('  Backfilled purchase_orders.approve to sales_manager');
    }

    console.log('Ensuring work order task pickup fields and task files table...');
    try {
      await db.sequelize.query(`ALTER TABLE work_order_tasks ADD COLUMN pickup_quantity VARCHAR(100) NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_quantity:', e.message); }
    try {
      await db.sequelize.query(`ALTER TABLE work_order_tasks ADD COLUMN pickup_condition VARCHAR(100) NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_condition:', e.message); }
    try {
      await db.sequelize.query(`ALTER TABLE work_order_tasks ADD COLUMN pickup_uom VARCHAR(50) NULL`);
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_uom:', e.message); }
    try {
      await db.sequelize.query(`
        CREATE TABLE IF NOT EXISTS work_order_task_files (
          id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
          task_id INT NOT NULL,
          image_url VARCHAR(500) NOT NULL,
          original_name VARCHAR(255) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_wot_files_task (task_id),
          CONSTRAINT fk_wot_files_task FOREIGN KEY (task_id) REFERENCES work_order_tasks(id) ON DELETE CASCADE
        )
      `);
      console.log('  work_order_task_files table ready');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  work_order_task_files:', e.message);
    }

    console.log('Adding purchase_order_items.unit_of_measure...');
    try {
      await db.sequelize.query('ALTER TABLE purchase_order_items ADD COLUMN unit_of_measure VARCHAR(100) NULL');
      console.log('  unit_of_measure column added');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  unit_of_measure:', e.message);
      else console.log('  unit_of_measure column already present');
    }
    try {
      await db.sequelize.query(`
        UPDATE purchase_order_items poi
        INNER JOIN products_services ps ON ps.id = poi.product_service_id
        SET poi.unit_of_measure = ps.unit_of_measure
        WHERE (poi.unit_of_measure IS NULL OR poi.unit_of_measure = '')
          AND ps.unit_of_measure IS NOT NULL AND TRIM(ps.unit_of_measure) != ''
      `);
      console.log('  Backfilled PO item UOM from products');
    } catch (e) {
      console.warn('  Backfill PO item UOM:', e.message);
    }

    console.log('Adding created_by to purchase_orders (sales scoping)...');
    try {
      await db.sequelize.query('ALTER TABLE purchase_orders ADD COLUMN created_by INT NULL');
      console.log('  created_by column added');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  created_by:', e.message);
      else console.log('  created_by column already present');
    }
    try {
      await db.sequelize.query('ALTER TABLE purchase_orders ADD INDEX idx_po_created_by (created_by)');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  idx_po_created_by:', e.message);
    }
    try {
      await db.sequelize.query(`
        UPDATE purchase_orders po
        INNER JOIN deals d ON po.deal_id = d.id
        SET po.created_by = d.assigned_to
        WHERE po.created_by IS NULL AND d.assigned_to IS NOT NULL
      `);
      console.log('  Backfilled purchase_orders.created_by from deals');
    } catch (e) {
      console.warn('  Backfill purchase_orders.created_by:', e.message);
    }

    console.log('Adding contact_type both enum value...');
    try {
      await db.sequelize.query(`
        ALTER TABLE contacts
        MODIFY contact_type ENUM('clients', 'vendors', 'both') DEFAULT NULL
      `);
      console.log('  contact_type enum includes both');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  contact_type both:', e.message);
      else console.log('  contact_type enum already updated');
    }

    console.log('Cleaning soft-deleted contact junction rows...');
    try {
      const [cc] = await db.sequelize.query('DELETE FROM company_contacts WHERE deleted_at IS NOT NULL');
      const [sc] = await db.sequelize.query('DELETE FROM supplier_contacts WHERE deleted_at IS NOT NULL');
      console.log(`  removed ${cc?.affectedRows ?? 0} company_contacts, ${sc?.affectedRows ?? 0} supplier_contacts`);
    } catch (e) {
      if (!e.message?.includes('Unknown column')) console.warn('  junction cleanup:', e.message);
    }

    console.log('Adding GRN item extra fields (make, model, serial number, units)...');
    for (const col of [
      'ADD COLUMN make VARCHAR(255) NULL',
      'ADD COLUMN model VARCHAR(255) NULL',
      'ADD COLUMN serial_number VARCHAR(255) NULL',
      'ADD COLUMN units INT NULL',
    ]) {
      try {
        await db.sequelize.query(`ALTER TABLE grn_items ${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) console.warn(`  grn_items ${col}:`, e.message);
      }
    }

    console.log('Adding reference_number to quotations and purchase_orders (continuing old ERP numbering)...');
    try {
      await db.sequelize.query('ALTER TABLE quotations ADD COLUMN reference_number INT NULL');
      console.log('  reference_number column added to quotations');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  quotations.reference_number:', e.message);
      else console.log('  quotations.reference_number already present');
    }
    try {
      await db.sequelize.query('ALTER TABLE purchase_orders ADD COLUMN reference_number INT NULL');
      console.log('  reference_number column added to purchase_orders');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  purchase_orders.reference_number:', e.message);
      else console.log('  purchase_orders.reference_number already present');
    }
    try {
      // Old ERP's last service quotation was QT/SERV/654/1 — continue from 655.
      const [result] = await db.sequelize.query(`
        UPDATE quotations q
        JOIN (
          SELECT id, (@svn := @svn + 1) AS rn
          FROM quotations, (SELECT @svn := 654) init
          WHERE reference_number IS NULL
          ORDER BY id ASC
        ) t ON t.id = q.id
        SET q.reference_number = t.rn
      `);
      if (result?.affectedRows) console.log(`  Backfilled reference_number for ${result.affectedRows} quotation(s), continuing from 655`);
    } catch (e) {
      console.warn('  Backfill quotations.reference_number:', e.message);
    }
    try {
      // Old ERP's last purchase quotation was QT/PURC/653/2 — continue from 654.
      const [result] = await db.sequelize.query(`
        UPDATE purchase_orders p
        JOIN (
          SELECT id, (@pon := @pon + 1) AS rn
          FROM purchase_orders, (SELECT @pon := 653) init
          WHERE reference_number IS NULL
          ORDER BY id ASC
        ) t ON t.id = p.id
        SET p.reference_number = t.rn
      `);
      if (result?.affectedRows) console.log(`  Backfilled reference_number for ${result.affectedRows} purchase order(s), continuing from 654`);
    } catch (e) {
      console.warn('  Backfill purchase_orders.reference_number:', e.message);
    }

    console.log('Creating error_logs table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS error_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NULL,
        user_id INT NULL,
        status_code INT NOT NULL,
        error_name VARCHAR(100) NULL,
        message TEXT NOT NULL,
        stack LONGTEXT NULL,
        method VARCHAR(10) NULL,
        url VARCHAR(500) NULL,
        ip_address VARCHAR(45) NULL,
        created_at DATETIME NOT NULL,
        INDEX idx_error_logs_tenant (tenant_id),
        INDEX idx_error_logs_user (user_id),
        INDEX idx_error_logs_status (status_code),
        INDEX idx_error_logs_created (created_at)
      )
    `);

    console.log('De-duplicating deal_terms rows...');
    try {
      // Earlier runs of this script appended a duplicate junction row per deal on every
      // execution (INSERT IGNORE with no unique key to ignore against). Collapse each
      // (deal_id, terms_and_conditions_id) pair to its earliest row, which preserves the
      // originally saved sort_order.
      const [dupes] = await db.sequelize.query(`
        SELECT COUNT(*) - COUNT(DISTINCT deal_id, terms_and_conditions_id) AS extra FROM deal_terms
      `);
      const extra = dupes?.[0]?.extra || 0;
      if (extra > 0) {
        await db.sequelize.query(`
          DELETE dt FROM deal_terms dt
          JOIN (
            SELECT MIN(id) AS keep_id, deal_id, terms_and_conditions_id
            FROM deal_terms
            GROUP BY deal_id, terms_and_conditions_id
          ) k ON k.deal_id = dt.deal_id
             AND k.terms_and_conditions_id = dt.terms_and_conditions_id
          WHERE dt.id > k.keep_id
        `);
        console.log(`  Removed ${extra} duplicate deal_terms row(s)`);
      } else {
        console.log('  No duplicate deal_terms rows');
      }
    } catch (e) {
      console.warn('  De-duplicate deal_terms:', e.message);
    }

    console.log('Adding users.signature column...');
    try {
      await db.sequelize.query(`ALTER TABLE users ADD COLUMN signature VARCHAR(255) NULL COMMENT 'Relative upload path to this user signature image, printed beside the stamp on documents they prepare'`);
      console.log('  Added users.signature');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  users.signature already exists, skipping');
    }

    console.log('Adding tenants.signature column...');
    try {
      await db.sequelize.query(`ALTER TABLE tenants ADD COLUMN signature VARCHAR(255) NULL COMMENT 'Relative upload path to the authorised signature image, stamped onto quotations/POs'`);
      console.log('  Added tenants.signature');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  tenants.signature already exists, skipping');
    }

    console.log('Adding expenses.expense_account_id column...');
    try {
      await db.sequelize.query(`ALTER TABLE expenses ADD COLUMN expense_account_id INT NULL COMMENT 'Chart of accounts row debited by this expense; falls back to the category map when null'`);
      console.log('  Added expenses.expense_account_id');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  expenses.expense_account_id already exists, skipping');
    }
    try {
      await db.sequelize.query(`ALTER TABLE expenses ADD CONSTRAINT fk_expenses_account FOREIGN KEY (expense_account_id) REFERENCES chart_of_accounts (id)`);
      console.log('  Added fk_expenses_account constraint');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  fk_expenses_account already exists, skipping');
    }

    console.log('Adding payment_transactions.journal_entry_id column...');
    try {
      await db.sequelize.query(`ALTER TABLE payment_transactions ADD COLUMN journal_entry_id INT NULL COMMENT 'Journal entry posted for this payment'`);
      console.log('  Added payment_transactions.journal_entry_id');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  payment_transactions.journal_entry_id already exists, skipping');
    }

    // payment_transactions.receipt_number: added to the model/schema long ago but never
    // captured as an ALTER step here, so any environment whose table predates that feature
    // (created via the CREATE TABLE IF NOT EXISTS above) is missing the column — every
    // receivable payment 500s with "Unknown column 'receipt_number' in 'INSERT INTO'".
    console.log('Adding payment_transactions.receipt_number column...');
    try {
      await db.sequelize.query(`ALTER TABLE payment_transactions ADD COLUMN receipt_number VARCHAR(50) NULL COMMENT 'Customer-facing receipt number, assigned for receivable-side payments'`);
      console.log('  Added payment_transactions.receipt_number');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  payment_transactions.receipt_number already exists, skipping');
    }
    try {
      await db.sequelize.query(`ALTER TABLE payment_transactions ADD INDEX idx_payment_transactions_receipt_number (tenant_id, receipt_number)`);
      console.log('  Added idx_payment_transactions_receipt_number');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  idx_payment_transactions_receipt_number already exists, skipping');
    }

    // Same gap as receipt_number above: these three columns are in the model/schema.sql
    // and live on the dev/production servers, but no ALTER step was ever added here, so
    // an environment migrated from an older schema.sql never gets them.
    console.log('Adding deal_inspection_reports.cargo_packing_type column...');
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_reports ADD COLUMN cargo_packing_type VARCHAR(100) NULL`);
      console.log('  Added deal_inspection_reports.cargo_packing_type');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  deal_inspection_reports.cargo_packing_type already exists, skipping');
    }

    console.log('Adding deal_inspection_requests.lumpsum_price column...');
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN lumpsum_price DECIMAL(15,2) NULL`);
      console.log('  Added deal_inspection_requests.lumpsum_price');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  deal_inspection_requests.lumpsum_price already exists, skipping');
    }

    console.log('Adding deals.service_payment_status column...');
    try {
      await db.sequelize.query(`ALTER TABLE deals ADD COLUMN service_payment_status VARCHAR(30) NULL`);
      console.log('  Added deals.service_payment_status');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  deals.service_payment_status already exists, skipping');
    }

    console.log('Adding quotations.requested_pickup_date column...');
    try {
      await db.sequelize.query(`ALTER TABLE quotations ADD COLUMN requested_pickup_date DATE NULL COMMENT 'Pickup date sales requested when submitting this quotation for approval'`);
      console.log('  Added quotations.requested_pickup_date');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  quotations.requested_pickup_date already exists, skipping');
    }

    console.log('Adding purchase_orders.requested_pickup_date column...');
    try {
      await db.sequelize.query(`ALTER TABLE purchase_orders ADD COLUMN requested_pickup_date DATE NULL COMMENT 'Pickup date sales requested when submitting this purchase quotation for approval'`);
      console.log('  Added purchase_orders.requested_pickup_date');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  purchase_orders.requested_pickup_date already exists, skipping');
    }

    console.log('Adding users.designation column...');
    try {
      await db.sequelize.query(`ALTER TABLE users ADD COLUMN designation VARCHAR(100) NULL COMMENT 'Optional job title/designation shown on documents'`);
      console.log('  Added users.designation');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  users.designation already exists, skipping');
    }

    console.log('Adding pickup-date workflow columns to quotations and purchase_orders...');
    for (const table of ['quotations', 'purchase_orders']) {
      try {
        await db.sequelize.query(`ALTER TABLE ${table} ADD COLUMN pickup_date_status VARCHAR(30) NULL COMMENT 'none | pending | confirmed | reschedule_requested'`);
        console.log(`  Added ${table}.pickup_date_status`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  ${table}.pickup_date_status already exists, skipping`);
      }
      try {
        await db.sequelize.query(`ALTER TABLE ${table} ADD COLUMN confirmed_pickup_date DATE NULL`);
        console.log(`  Added ${table}.confirmed_pickup_date`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  ${table}.confirmed_pickup_date already exists, skipping`);
      }
      try {
        await db.sequelize.query(`ALTER TABLE ${table} ADD COLUMN pickup_reschedule_note TEXT NULL`);
        console.log(`  Added ${table}.pickup_reschedule_note`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  ${table}.pickup_reschedule_note already exists, skipping`);
      }
    }

    console.log('Adding deal_inspection_requests.preferred_inspection_date column...');
    try {
      await db.sequelize.query(`ALTER TABLE deal_inspection_requests ADD COLUMN preferred_inspection_date DATE NULL COMMENT 'Preferred date for inspection requested at submission time'`);
      console.log('  Added deal_inspection_requests.preferred_inspection_date');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  deal_inspection_requests.preferred_inspection_date already exists, skipping');
    }

    console.log('Ensuring users.impersonate permission exists and granting to admin roles...');
    try {
      try {
        if (await permissionsColumnIsEnum('action')) await db.sequelize.query(`
          ALTER TABLE permissions MODIFY COLUMN action ENUM(
            'create','read','update','delete','approve','export','impersonate'
          ) NOT NULL
        `);
      } catch (e) {
        console.warn('  permissions.action enum alter:', e.message);
      }
      await db.sequelize.query(
        `INSERT IGNORE INTO permissions (name, display_name, module, action, description) VALUES (?, ?, ?, ?, ?)`,
        { replacements: ['users.impersonate', 'Impersonate Users', 'users', 'impersonate', 'Permission to log in as another user'] }
      );
      const [impRoles] = await db.sequelize.query(`SELECT id FROM roles WHERE name IN ('admin','super_admin','tenant_admin')`);
      const [[impPerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'users.impersonate' LIMIT 1`);
      if (impPerm?.id) {
        for (const role of impRoles || []) {
          try {
            await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, {
              replacements: [role.id, impPerm.id],
            });
          } catch (e) { /* ignore dupes */ }
        }
      }
      console.log('  users.impersonate permission ensured and granted to admin roles');
    } catch (e) {
      console.warn('  users.impersonate permission setup:', e.message);
    }

    console.log('Creating commission_settings table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS commission_settings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        commission_percentage DECIMAL(5,2) NOT NULL,
        effective_from DATE NOT NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_by INT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_cs_tenant (tenant_id),
        INDEX idx_cs_user (user_id),
        INDEX idx_cs_active (is_active),
        CONSTRAINT fk_commission_settings_user FOREIGN KEY (user_id) REFERENCES users(id),
        CONSTRAINT fk_commission_settings_created_by FOREIGN KEY (created_by) REFERENCES users(id)
      )
    `);

    console.log('Creating commissions table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS commissions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        quotation_id INT NOT NULL,
        deal_id INT NULL,
        quotation_amount DECIMAL(15,2) NOT NULL,
        commission_percentage DECIMAL(5,2) NOT NULL,
        commission_amount DECIMAL(15,2) NOT NULL,
        status ENUM('accrued','paid','in_payroll') NOT NULL DEFAULT 'accrued',
        payslip_id INT NULL,
        journal_entry_id INT NULL,
        paid_at DATETIME NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        UNIQUE KEY uq_commission_tenant_quotation (tenant_id, quotation_id),
        INDEX idx_comm_tenant (tenant_id),
        INDEX idx_comm_user (user_id),
        INDEX idx_comm_status (status),
        CONSTRAINT fk_commissions_user FOREIGN KEY (user_id) REFERENCES users(id),
        CONSTRAINT fk_commissions_quotation FOREIGN KEY (quotation_id) REFERENCES quotations(id)
      )
    `);

    console.log('Creating deal_inspection_location_tokens table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS deal_inspection_location_tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        token VARCHAR(64) NOT NULL UNIQUE,
        inspection_request_id INT NOT NULL,
        tenant_id INT NOT NULL,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_dilt_request (inspection_request_id),
        INDEX idx_dilt_tenant (tenant_id),
        CONSTRAINT fk_dilt_inspection_request FOREIGN KEY (inspection_request_id) REFERENCES deal_inspection_requests(id) ON DELETE CASCADE
      )
    `);

    console.log('Backfilling chart of accounts 2410 Commission Payable / 5710 Staff Commission Expense for existing tenants...');
    try {
      const [tenants] = await db.sequelize.query(`SELECT id FROM tenants`);
      for (const t of tenants || []) {
        const [existing] = await db.sequelize.query(
          `SELECT code FROM chart_of_accounts WHERE tenant_id = ? AND code IN ('2410','5710')`,
          { replacements: [t.id] }
        );
        const existingCodes = new Set((existing || []).map((r) => r.code));
        if (!existingCodes.has('2410')) {
          await db.sequelize.query(
            `INSERT INTO chart_of_accounts (tenant_id, code, name, type, sub_type, normal_balance, is_group, is_system, is_active, sort_order, created_at, updated_at)
             VALUES (?, '2410', 'Commission Payable', 'liability', 'current_liability', 'credit', 0, 1, 1, 145, NOW(), NOW())`,
            { replacements: [t.id] }
          ).catch((e) => console.warn(`  tenant ${t.id}: 2410 insert skipped:`, e.message));
        }
        if (!existingCodes.has('5710')) {
          await db.sequelize.query(
            `INSERT INTO chart_of_accounts (tenant_id, code, name, type, sub_type, normal_balance, is_group, is_system, is_active, sort_order, created_at, updated_at)
             VALUES (?, '5710', 'Staff Commission Expense', 'expense', 'operating_expense', 'debit', 0, 1, 1, 475, NOW(), NOW())`,
            { replacements: [t.id] }
          ).catch((e) => console.warn(`  tenant ${t.id}: 5710 insert skipped:`, e.message));
        }
      }
      console.log('  Chart of accounts backfill complete');
    } catch (e) {
      console.warn('  Chart of accounts backfill:', e.message);
    }

    console.log('Seeding UAE public holiday calendar (fixed-date holidays only) for existing tenants...');
    try {
      // Fixed-date UAE public holidays only. Islamic-calendar holidays (Eid al-Fitr,
      // Eid al-Adha, Islamic New Year, Prophet's Birthday) shift every year and require
      // an authoritative lookup for the correct Gregorian dates — guessing them would be
      // worse than leaving them out. HR should add those manually via the Holiday
      // Calendar UI once the moving dates for the year are confirmed.
      const currentYear = new Date().getFullYear();
      const FIXED_HOLIDAYS = (year) => ([
        [`${year}-01-01`, "New Year's Day"],
        [`${year}-12-01`, 'Commemoration Day'],
        [`${year}-12-02`, 'UAE National Day'],
        [`${year}-12-03`, 'UAE National Day (Day 2)'],
      ]);

      const [holidayTenants] = await db.sequelize.query(`SELECT id FROM tenants`);
      for (const t of holidayTenants || []) {
        for (const year of [currentYear, currentYear + 1]) {
          for (const [holidayDate, name] of FIXED_HOLIDAYS(year)) {
            await db.sequelize.query(
              `INSERT IGNORE INTO holidays (tenant_id, name, holiday_date, is_recurring, created_at, updated_at)
               VALUES (?, ?, ?, 1, NOW(), NOW())`,
              { replacements: [t.id, name, holidayDate] }
            ).catch((e) => console.warn(`  tenant ${t.id}: holiday ${holidayDate} insert skipped:`, e.message));
          }
        }
      }
      console.log('  Holiday calendar backfill complete (fixed-date holidays for current + next year)');
    } catch (e) {
      console.warn('  Holiday calendar backfill:', e.message);
    }

    // -----------------------------------------------------------------------
    // Expanded Employee Record (HRM) — profile, addresses, work location,
    // compliance IDs, and child tables for contacts/dependents/qualifications/
    // skills/certifications/previous employment/documents/notes/history/
    // profile-change-requests. All new employees columns are nullable.
    // -----------------------------------------------------------------------
    console.log('Adding expanded-profile columns to employees...');
    {
      const employeeColumns = [
        ['profile_photo', 'VARCHAR(500) NULL'],
        ['middle_name', 'VARCHAR(100) NULL'],
        ['preferred_name', 'VARCHAR(100) NULL'],
        ['legal_full_name', 'VARCHAR(255) NULL'],
        ['marital_status', `ENUM('single','married','divorced','widowed') NULL`],
        ['religion', 'VARCHAR(50) NULL'],
        ['blood_group', 'VARCHAR(10) NULL'],
        ['personal_email', 'VARCHAR(150) NULL'],
        ['work_email', 'VARCHAR(150) NULL'],
        ['personal_phone', 'VARCHAR(20) NULL'],
        ['work_phone', 'VARCHAR(20) NULL'],
        ['current_address_line1', 'VARCHAR(255) NULL'],
        ['current_address_city', 'VARCHAR(100) NULL'],
        ['current_address_emirate', 'VARCHAR(100) NULL'],
        ['current_address_country', 'VARCHAR(100) NULL'],
        ['current_address_postal', 'VARCHAR(20) NULL'],
        ['permanent_address_line1', 'VARCHAR(255) NULL'],
        ['permanent_address_city', 'VARCHAR(100) NULL'],
        ['permanent_address_emirate', 'VARCHAR(100) NULL'],
        ['permanent_address_country', 'VARCHAR(100) NULL'],
        ['permanent_address_postal', 'VARCHAR(20) NULL'],
        ['work_location_id', 'INT NULL'],
        ['probation_start', 'DATE NULL'],
        ['probation_end', 'DATE NULL'],
        ['confirmation_date', 'DATE NULL'],
        ['labour_card_no', 'VARCHAR(50) NULL'],
        ['passport_issue_date', 'DATE NULL'],
        ['passport_expiry_date', 'DATE NULL'],
        ['emirates_id_number', 'VARCHAR(60) NULL'],
        ['emirates_id_issue_date', 'DATE NULL'],
        ['emirates_id_expiry_date', 'DATE NULL'],
        ['visa_number', 'VARCHAR(60) NULL'],
        ['visa_issue_date', 'DATE NULL'],
        ['visa_expiry_date', 'DATE NULL'],
        ['labour_card_issue_date', 'DATE NULL'],
        ['labour_card_expiry_date', 'DATE NULL'],
        ['mol_person_id', 'VARCHAR(50) NULL'],
        ['wps_person_code', 'VARCHAR(50) NULL'],
        ['tax_id', 'VARCHAR(50) NULL'],
        ['payment_method_detail', 'VARCHAR(50) NULL'],
        ['routing_code', 'VARCHAR(50) NULL'],
        ['salary_visible_to_employee', 'TINYINT(1) NULL DEFAULT 1'],
      ];
      for (const [col, ddl] of employeeColumns) {
        try {
          await db.sequelize.query(`ALTER TABLE employees ADD COLUMN ${col} ${ddl}`);
          console.log(`  Added employees.${col}`);
        } catch (e) {
          if (!isDuplicateSchemaError(e)) throw e;
          console.log(`  employees.${col} already exists, skipping`);
        }
      }
    }

    console.log('Creating work_locations table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS work_locations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        name VARCHAR(150) NOT NULL,
        address VARCHAR(255) NULL,
        latitude DECIMAL(10,7) NULL,
        longitude DECIMAL(10,7) NULL,
        geofence_radius_meters INT NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_wl_tenant (tenant_id)
      )
    `);

    console.log('Adding employees.work_location_id foreign key...');
    try {
      await db.sequelize.query(`ALTER TABLE employees ADD CONSTRAINT fk_employees_work_location FOREIGN KEY (work_location_id) REFERENCES work_locations(id)`);
      console.log('  Added fk_employees_work_location');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  fk_employees_work_location already exists, skipping');
    }

    console.log('Seeding one "Main Office" work_location per tenant...');
    try {
      const [wlTenants] = await db.sequelize.query(`SELECT id FROM tenants`);
      for (const t of wlTenants || []) {
        const [[existing]] = await db.sequelize.query(
          `SELECT id FROM work_locations WHERE tenant_id = ? AND name = 'Main Office' LIMIT 1`,
          { replacements: [t.id] }
        );
        if (!existing) {
          await db.sequelize.query(
            `INSERT INTO work_locations (tenant_id, name, is_active, created_at, updated_at) VALUES (?, 'Main Office', 1, NOW(), NOW())`,
            { replacements: [t.id] }
          );
        }
      }
      console.log('  Main Office work_location seed complete');
    } catch (e) {
      console.warn('  work_locations seed:', e.message);
    }

    console.log('Creating employee child tables (contacts/dependents/qualifications/skills/certifications/previous-employment/documents/notes/history/change-requests)...');

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_emergency_contacts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        name VARCHAR(150) NULL,
        relationship VARCHAR(50) NULL,
        phone VARCHAR(20) NULL,
        email VARCHAR(150) NULL,
        is_primary TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_eec_tenant (tenant_id),
        INDEX idx_eec_employee (employee_id),
        CONSTRAINT fk_eec_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_dependents (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        name VARCHAR(150) NULL,
        relationship VARCHAR(50) NULL,
        date_of_birth DATE NULL,
        id_number VARCHAR(50) NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_ed_tenant (tenant_id),
        INDEX idx_ed_employee (employee_id),
        CONSTRAINT fk_ed_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_qualifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        degree VARCHAR(150) NULL,
        institution VARCHAR(150) NULL,
        year INT NULL,
        grade VARCHAR(50) NULL,
        file_path VARCHAR(500) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_eq_tenant (tenant_id),
        INDEX idx_eq_employee (employee_id),
        CONSTRAINT fk_eq_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_skills (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        skill_name VARCHAR(100) NULL,
        proficiency_level ENUM('beginner','intermediate','advanced','expert') NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_es_tenant (tenant_id),
        INDEX idx_es_employee (employee_id),
        CONSTRAINT fk_es_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_certifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        name VARCHAR(150) NULL,
        issuer VARCHAR(150) NULL,
        certificate_number VARCHAR(100) NULL,
        issue_date DATE NULL,
        expiry_date DATE NULL,
        file_path VARCHAR(500) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_ec_tenant (tenant_id),
        INDEX idx_ec_employee (employee_id),
        CONSTRAINT fk_ec_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_previous_employment (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        company_name VARCHAR(150) NULL,
        job_title VARCHAR(150) NULL,
        start_date DATE NULL,
        end_date DATE NULL,
        reason_for_leaving TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_epe_tenant (tenant_id),
        INDEX idx_epe_employee (employee_id),
        CONSTRAINT fk_epe_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS document_types (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NULL,
        name VARCHAR(100) NOT NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_dt_tenant (tenant_id)
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_documents (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        document_type_id INT NULL,
        document_number VARCHAR(100) NULL,
        issue_date DATE NULL,
        expiry_date DATE NULL,
        file_path VARCHAR(500) NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_edoc_tenant (tenant_id),
        INDEX idx_edoc_employee (employee_id),
        CONSTRAINT fk_edoc_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
        CONSTRAINT fk_edoc_document_type FOREIGN KEY (document_type_id) REFERENCES document_types(id)
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_notes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        note_text TEXT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_en_tenant (tenant_id),
        INDEX idx_en_employee (employee_id),
        CONSTRAINT fk_en_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
        CONSTRAINT fk_en_created_by FOREIGN KEY (created_by) REFERENCES users(id)
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_history (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        event_type ENUM('joined','department_change','designation_change','manager_change','status_change','salary_change','promotion','transfer','other') NOT NULL,
        field_name VARCHAR(50) NULL,
        old_value VARCHAR(255) NULL,
        new_value VARCHAR(255) NULL,
        effective_date DATE NULL,
        reason TEXT NULL,
        recorded_by INT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_eh_tenant (tenant_id),
        INDEX idx_eh_employee (employee_id),
        CONSTRAINT fk_eh_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
        CONSTRAINT fk_eh_recorded_by FOREIGN KEY (recorded_by) REFERENCES users(id)
      )
    `);

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS profile_change_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        field_group VARCHAR(50) NULL,
        changes JSON NULL,
        status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
        reviewed_by INT NULL,
        reviewed_at DATETIME NULL,
        rejection_reason VARCHAR(255) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_pcr_tenant (tenant_id),
        INDEX idx_pcr_employee (employee_id),
        INDEX idx_pcr_status (status),
        CONSTRAINT fk_pcr_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
        CONSTRAINT fk_pcr_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users(id)
      )
    `);

    console.log('Seeding document_types lookup...');
    try {
      const docTypeNames = ['Passport', 'UAE Visa', 'Emirates ID', 'Labour Card', 'Medical Insurance', 'Driving License', 'Other'];
      for (const name of docTypeNames) {
        const [[existing]] = await db.sequelize.query(
          `SELECT id FROM document_types WHERE tenant_id IS NULL AND name = ? LIMIT 1`,
          { replacements: [name] }
        );
        if (!existing) {
          await db.sequelize.query(
            `INSERT INTO document_types (tenant_id, name, is_active, created_at, updated_at) VALUES (NULL, ?, 1, NOW(), NOW())`,
            { replacements: [name] }
          );
        }
      }
      console.log('  document_types seed complete');
    } catch (e) {
      console.warn('  document_types seed:', e.message);
    }

    console.log('Creating employee_assets table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS employee_assets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        employee_id INT NOT NULL,
        asset_type VARCHAR(100) NULL,
        asset_name VARCHAR(150) NULL,
        serial_number VARCHAR(100) NULL,
        assigned_date DATE NULL,
        condition_notes TEXT NULL,
        status ENUM('assigned','returned') NOT NULL DEFAULT 'assigned',
        returned_date DATE NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_ea_tenant (tenant_id),
        INDEX idx_ea_employee (employee_id),
        INDEX idx_ea_status (status),
        CONSTRAINT fk_ea_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      )
    `);

    console.log('Adding lat/lng/ip columns to attendance_records...');
    {
      const attendanceColumns = [
        ['check_in_lat', 'DECIMAL(10,7) NULL'],
        ['check_in_lng', 'DECIMAL(10,7) NULL'],
        ['check_out_lat', 'DECIMAL(10,7) NULL'],
        ['check_out_lng', 'DECIMAL(10,7) NULL'],
        ['check_in_ip', 'VARCHAR(45) NULL'],
        ['check_out_ip', 'VARCHAR(45) NULL'],
      ];
      for (const [col, ddl] of attendanceColumns) {
        try {
          await db.sequelize.query(`ALTER TABLE attendance_records ADD COLUMN ${col} ${ddl}`);
          console.log(`  Added attendance_records.${col}`);
        } catch (e) {
          if (!isDuplicateSchemaError(e)) throw e;
          console.log(`  attendance_records.${col} already exists, skipping`);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Chart of Accounts: sub-account hierarchy for 5100/5200/5300/5400
    // (client UAT gap — expense accounts were flat, with nothing to drill
    // into under the cascading account picker). Converts these 4 existing
    // system expense accounts to group (parent) accounts and adds leaf
    // children under each. Existing journal_entry_lines already posted
    // directly against the 4 parent codes are left untouched — converting
    // an account to is_group=true does not invalidate historical postings,
    // it only blocks *new* postings against it (enforced by
    // resolveExpenseAccount / getSystemAccountId, whose EXPENSE_CATEGORY_TO_CODE
    // mapping in chartOfAccounts.service.js was updated in this same change
    // to default to the new leaf children instead).
    // -----------------------------------------------------------------------
    console.log('Backfilling any missing default system accounts (e.g. 2300 Unearned Revenue) for tenants with a partially-seeded Chart of Accounts...');
    try {
      const { DEFAULT_ACCOUNTS } = require('./src/services/chartOfAccounts.service');
      const [baseTenants] = await db.sequelize.query('SELECT id FROM tenants');
      for (const t of baseTenants || []) {
        const [existingCodeRows] = await db.sequelize.query(
          'SELECT code FROM chart_of_accounts WHERE tenant_id = ?',
          { replacements: [t.id] }
        );
        const existingCodes = new Set((existingCodeRows || []).map((r) => r.code));
        if (existingCodes.size === 0) continue; // fully-empty tenants are handled by the full seed below
        // Only top-level (non-child) defaults here — hierarchy children are seeded by the
        // dedicated step below, which resolves each parent's real DB id.
        for (const a of DEFAULT_ACCOUNTS.filter((d) => !d.parentCode)) {
          if (existingCodes.has(a.code)) continue;
          await db.sequelize.query(
            `INSERT INTO chart_of_accounts (tenant_id, code, name, type, sub_type, normal_balance, is_group, is_system, is_active, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, NOW(), NOW())`,
            { replacements: [t.id, a.code, a.name, a.type, a.sub_type || null, a.normal_balance, a.isGroup ? 1 : 0, a.sort_order || 0] }
          ).catch((e) => console.warn(`  tenant ${t.id}: ${a.code} insert skipped:`, e.message));
          console.log(`  tenant ${t.id}: created missing default account ${a.code} ${a.name}`);
        }
      }
      console.log('  Missing default system accounts backfill complete');
    } catch (e) {
      console.warn('  Missing default system accounts backfill:', e.message);
    }

    console.log('Backfilling chart-of-accounts sub-account hierarchy (5100/5200/5300/5400 groups + children) for existing tenants...');
    try {
      const { seedDefaultAccounts } = require('./src/services/chartOfAccounts.service');
      const { clearAccountCache } = require('./src/services/journalEntry.service');

      const PARENT_CODES = ['5100', '5200', '5300', '5400'];
      const CHILD_DEFS = [
        ['5100', '5110', 'Office Supplies', 421],
        ['5100', '5120', 'Rent & Utilities', 422],
        ['5100', '5130', 'IT & Software', 423],
        ['5100', '5140', 'Miscellaneous G&A', 424],
        ['5200', '5210', 'Raw Materials', 431],
        ['5200', '5220', 'Equipment Purchase', 432],
        ['5200', '5230', 'Equipment Rental', 433],
        ['5300', '5310', 'Legal & Consulting', 441],
        ['5300', '5320', 'Audit & Accounting', 442],
        ['5400', '5410', 'Fuel', 451],
        ['5400', '5420', 'Vehicle Maintenance', 452],
        ['5400', '5430', 'Vehicle Insurance & Registration', 453],
      ];
      const PARENT_META = {
        '5100': { name: 'General & Administrative Expenses', type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', sort_order: 420 },
        '5200': { name: 'Materials & Equipment', type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', sort_order: 430 },
        '5300': { name: 'Professional Services', type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', sort_order: 440 },
        '5400': { name: 'Fuel & Transport', type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', sort_order: 450 },
      };

      const [coaTenants] = await db.sequelize.query('SELECT id FROM tenants');
      for (const t of coaTenants || []) {
        const [[totalRow]] = await db.sequelize.query(
          'SELECT COUNT(*) c FROM chart_of_accounts WHERE tenant_id = ?',
          { replacements: [t.id] }
        );
        if ((totalRow?.c || 0) === 0) {
          // Tenant has no Chart of Accounts at all yet — the full default seed
          // (updated in this change) already includes the hierarchy.
          await seedDefaultAccounts(t.id).catch((e) => console.warn(`  tenant ${t.id}: full COA seed skipped:`, e.message));
          continue;
        }

        // Promote each existing parent code to a group account (if not already), inserting it
        // first if some earlier partial seed (e.g. the 2410/5710 backfill above) means this
        // tenant has a nonzero account count but is still missing 5100/5200/5300/5400 outright.
        // Report how many pre-existing journal_entry_lines reference it (left untouched).
        for (const code of PARENT_CODES) {
          let [[parentRow]] = await db.sequelize.query(
            'SELECT id, is_group FROM chart_of_accounts WHERE tenant_id = ? AND code = ?',
            { replacements: [t.id, code] }
          );
          if (!parentRow) {
            const meta = PARENT_META[code];
            await db.sequelize.query(
              `INSERT INTO chart_of_accounts (tenant_id, code, name, type, sub_type, normal_balance, is_group, is_system, is_active, sort_order, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, ?, NOW(), NOW())`,
              { replacements: [t.id, code, meta.name, meta.type, meta.sub_type, meta.normal_balance, meta.sort_order] }
            ).catch((e) => console.warn(`  tenant ${t.id}: ${code} insert skipped:`, e.message));
            console.log(`  tenant ${t.id}: created missing parent account ${code} ${meta.name} (as group)`);
            [[parentRow]] = await db.sequelize.query(
              'SELECT id, is_group FROM chart_of_accounts WHERE tenant_id = ? AND code = ?',
              { replacements: [t.id, code] }
            );
            if (!parentRow) continue;
          }
          const [[jelCount]] = await db.sequelize.query(
            'SELECT COUNT(*) c FROM journal_entry_lines WHERE account_id = ?',
            { replacements: [parentRow.id] }
          );
          if (jelCount?.c > 0) {
            console.log(`  tenant ${t.id}: account ${code} has ${jelCount.c} pre-existing journal_entry_lines — left untouched`);
          }
          if (!parentRow.is_group) {
            await db.sequelize.query('UPDATE chart_of_accounts SET is_group = 1 WHERE id = ?', { replacements: [parentRow.id] });
            console.log(`  tenant ${t.id}: promoted ${code} to a group account`);
          } else {
            console.log(`  tenant ${t.id}: ${code} already a group account, skipping`);
          }
        }

        // Insert missing children, resolving each parent's actual DB id (never hardcoded).
        for (const [parentCode, code, name, sortOrder] of CHILD_DEFS) {
          const [[existingChild]] = await db.sequelize.query(
            'SELECT id FROM chart_of_accounts WHERE tenant_id = ? AND code = ?',
            { replacements: [t.id, code] }
          );
          if (existingChild) {
            console.log(`  tenant ${t.id}: ${code} already exists, skipping`);
            continue;
          }
          const [[parentRow]] = await db.sequelize.query(
            'SELECT id FROM chart_of_accounts WHERE tenant_id = ? AND code = ?',
            { replacements: [t.id, parentCode] }
          );
          if (!parentRow) continue;
          const meta = PARENT_META[parentCode];
          await db.sequelize.query(
            `INSERT INTO chart_of_accounts (tenant_id, code, name, type, sub_type, normal_balance, is_group, parent_id, is_system, is_active, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, 1, ?, NOW(), NOW())`,
            { replacements: [t.id, code, name, meta.type, meta.sub_type, meta.normal_balance, parentRow.id, sortOrder] }
          ).catch((e) => console.warn(`  tenant ${t.id}: ${code} insert skipped:`, e.message));
          console.log(`  tenant ${t.id}: created ${code} ${name} under parent ${parentCode}`);
        }

        clearAccountCache(t.id);
      }
      console.log('  Chart of accounts sub-account hierarchy backfill complete');
    } catch (e) {
      console.warn('  Chart of accounts sub-account hierarchy backfill:', e.message);
    }

    // Each expense category gets its own default GL account (previously a hardcoded code map).
    // Only the new, empty column is filled: existing categories, expenses and journals are untouched.
    console.log('Adding expense_categories.default_account_id column...');
    try {
      await db.sequelize.query(`ALTER TABLE expense_categories ADD COLUMN default_account_id INT NULL COMMENT 'Postable expense account debited by default for this category'`);
      console.log('  Added expense_categories.default_account_id');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  expense_categories.default_account_id already exists, skipping');
    }
    try {
      await db.sequelize.query(`ALTER TABLE expense_categories ADD CONSTRAINT fk_expense_categories_account FOREIGN KEY (default_account_id) REFERENCES chart_of_accounts (id)`);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  fk_expense_categories_account:', e.message);
    }
    try {
      const { EXPENSE_CATEGORY_TO_CODE } = require('./src/services/chartOfAccounts.service');
      const fill = async (value, code) => {
        await db.sequelize.query(
          `UPDATE expense_categories ec
             JOIN chart_of_accounts c ON c.tenant_id = ec.tenant_id AND c.code = ? AND c.is_group = 0
             SET ec.default_account_id = c.id
           WHERE ec.default_account_id IS NULL ${value ? 'AND ec.value = ?' : ''}`,
          { replacements: value ? [code, value] : [code] }
        );
      };
      for (const [value, code] of Object.entries(EXPENSE_CATEGORY_TO_CODE)) await fill(value, code);
      await fill(null, '5140'); // any other (custom) category -> Miscellaneous G&A
      console.log('  expense_categories.default_account_id backfilled where empty');
    } catch (e) {
      console.warn('  expense_categories default account backfill:', e.message);
    }

    // Vendor bills: PO approval accrues (Dr expense / Cr 2200); the supplier's invoice is recorded as a
    // vendor bill (Dr 2200 + Dr Input VAT / Cr 2000); payment clears AP. purchase_orders.bill_flow
    // defaults to 0 so every PO approved before this change keeps its existing behaviour untouched.
    console.log('Adding purchase_orders.bill_flow / expense_account_id columns...');
    for (const [col, ddl] of [
      ['bill_flow', `ALTER TABLE purchase_orders ADD COLUMN bill_flow TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = accrued at approval and settled via vendor bills; 0 = legacy (AP credited at approval)'`],
      ['expense_account_id', `ALTER TABLE purchase_orders ADD COLUMN expense_account_id INT NULL COMMENT 'Expense head debited when the PO is approved'`],
    ]) {
      try {
        await db.sequelize.query(ddl);
        console.log(`  Added purchase_orders.${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  purchase_orders.${col} already exists, skipping`);
      }
    }

    console.log('Creating vendor_bills table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS vendor_bills (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        bill_number VARCHAR(30) NOT NULL,
        purchase_order_id INT NOT NULL,
        supplier_id INT NULL,
        company_id INT NULL,
        supplier_invoice_no VARCHAR(100) NOT NULL,
        supplier_trn VARCHAR(50) NULL,
        bill_date DATE NOT NULL,
        due_date DATE NULL,
        subtotal DECIMAL(15,2) NOT NULL,
        vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        total DECIMAL(15,2) NOT NULL,
        paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'open',
        attachment_path VARCHAR(500) NULL,
        notes TEXT NULL,
        journal_entry_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_vendor_bills_number (tenant_id, bill_number),
        INDEX idx_vendor_bills_tenant (tenant_id),
        INDEX idx_vendor_bills_po (purchase_order_id),
        INDEX idx_vendor_bills_status (status),
        CONSTRAINT fk_vendor_bills_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
        CONSTRAINT fk_vendor_bills_po FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Credit notes: a posted tax invoice is corrected by a credit note, never edited or deleted.
    console.log('Adding tax_invoices.credited_amount column...');
    try {
      await db.sequelize.query(`ALTER TABLE tax_invoices ADD COLUMN credited_amount DECIMAL(15,2) NOT NULL DEFAULT 0 COMMENT 'Total of credit notes issued against this invoice'`);
      console.log('  Added tax_invoices.credited_amount');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  tax_invoices.credited_amount already exists, skipping');
    }

    console.log('Creating credit_notes table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS credit_notes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        credit_note_number VARCHAR(30) NOT NULL,
        tax_invoice_id INT NOT NULL,
        credit_date DATE NOT NULL,
        reason VARCHAR(100) NOT NULL,
        notes TEXT NULL,
        subtotal DECIMAL(15,2) NOT NULL,
        vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        total DECIMAL(15,2) NOT NULL,
        journal_entry_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_credit_notes_number (tenant_id, credit_note_number),
        INDEX idx_credit_notes_tenant (tenant_id),
        INDEX idx_credit_notes_invoice (tax_invoice_id),
        CONSTRAINT fk_credit_notes_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
        CONSTRAINT fk_credit_notes_invoice FOREIGN KEY (tax_invoice_id) REFERENCES tax_invoices(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Supplier bills without a purchase order (unpaid expenses): Dr expense (+ Input VAT) / Cr 2000.
    console.log('Allowing vendor_bills without a purchase order...');
    try {
      await db.sequelize.query('ALTER TABLE vendor_bills MODIFY purchase_order_id INT NULL');
      console.log('  vendor_bills.purchase_order_id is now nullable');
    } catch (e) {
      console.log('  vendor_bills.purchase_order_id: ' + e.message);
    }
    try {
      await db.sequelize.query(`ALTER TABLE vendor_bills ADD COLUMN expense_account_id INT NULL COMMENT 'Expense account debited by a bill entered without a PO'`);
      console.log('  Added vendor_bills.expense_account_id');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  vendor_bills.expense_account_id already exists, skipping');
    }

    // A supplier bill can clear a work order expense accrual (Dr 2200 / Cr 2000).
    try {
      await db.sequelize.query(`ALTER TABLE vendor_bills ADD COLUMN expense_id INT NULL COMMENT 'Work order expense this bill clears (Dr 2200 / Cr 2000)'`);
      console.log('  Added vendor_bills.expense_id');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  vendor_bills.expense_id already exists, skipping');
    }

    // Manual expenses are paid-only postings with VAT + receipt details.
    console.log('Adding expenses VAT / receipt columns...');
    for (const [col, ddl] of [
      ['net_amount', `ALTER TABLE expenses ADD COLUMN net_amount DECIMAL(15,2) NULL COMMENT 'Amount before VAT (null on older rows: amount is the net)'`],
      ['vat_amount', `ALTER TABLE expenses ADD COLUMN vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0 COMMENT 'Recoverable input VAT posted to 1200'`],
      ['vat_rate', `ALTER TABLE expenses ADD COLUMN vat_rate DECIMAL(5,2) NULL`],
      ['receipt_no', `ALTER TABLE expenses ADD COLUMN receipt_no VARCHAR(100) NULL`],
      ['supplier_trn', `ALTER TABLE expenses ADD COLUMN supplier_trn VARCHAR(50) NULL`],
      ['attachment_path', `ALTER TABLE expenses ADD COLUMN attachment_path VARCHAR(500) NULL`],
    ]) {
      try {
        await db.sequelize.query(ddl);
        console.log(`  Added expenses.${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  expenses.${col} already exists, skipping`);
      }
    }

    // Supplier debit notes and advances.
    console.log('Adding vendor_bills.debit_note_amount...');
    try {
      await db.sequelize.query(`ALTER TABLE vendor_bills ADD COLUMN debit_note_amount DECIMAL(15,2) NOT NULL DEFAULT 0 COMMENT 'Total of supplier debit notes against this bill'`);
      console.log('  Added vendor_bills.debit_note_amount');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  vendor_bills.debit_note_amount already exists, skipping');
    }
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS supplier_debit_notes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        debit_note_number VARCHAR(30) NOT NULL,
        vendor_bill_id INT NOT NULL,
        supplier_id INT NULL,
        company_id INT NULL,
        note_date DATE NOT NULL,
        reason VARCHAR(100) NOT NULL,
        notes TEXT NULL,
        subtotal DECIMAL(15,2) NOT NULL,
        vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        total DECIMAL(15,2) NOT NULL,
        credit_account_id INT NULL,
        journal_entry_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_sdn_number (tenant_id, debit_note_number),
        INDEX idx_sdn_tenant (tenant_id),
        INDEX idx_sdn_bill (vendor_bill_id),
        INDEX idx_sdn_supplier (supplier_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS supplier_advances (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        advance_number VARCHAR(30) NOT NULL,
        supplier_id INT NOT NULL,
        advance_date DATE NOT NULL,
        amount DECIMAL(15,2) NOT NULL,
        applied_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        payment_account_id INT NULL,
        payment_method VARCHAR(100) NULL,
        reference_no VARCHAR(100) NULL,
        notes TEXT NULL,
        journal_entry_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_sadv_number (tenant_id, advance_number),
        INDEX idx_sadv_tenant (tenant_id),
        INDEX idx_sadv_supplier (supplier_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS supplier_advance_applications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        advance_id INT NOT NULL,
        vendor_bill_id INT NOT NULL,
        amount DECIMAL(15,2) NOT NULL,
        applied_at DATE NOT NULL,
        journal_entry_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_saa_tenant (tenant_id),
        INDEX idx_saa_advance (advance_id),
        INDEX idx_saa_bill (vendor_bill_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Customer refunds on credit notes.
    for (const [col, ddl] of [
      ['refund_amount', `ALTER TABLE credit_notes ADD COLUMN refund_amount DECIMAL(15,2) NOT NULL DEFAULT 0`],
      ['refund_account_id', `ALTER TABLE credit_notes ADD COLUMN refund_account_id INT NULL`],
      ['refund_method', `ALTER TABLE credit_notes ADD COLUMN refund_method VARCHAR(100) NULL`],
      ['refund_reference', `ALTER TABLE credit_notes ADD COLUMN refund_reference VARCHAR(100) NULL`],
    ]) {
      try {
        await db.sequelize.query(ddl);
        console.log(`  Added credit_notes.${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  credit_notes.${col} already exists, skipping`);
      }
    }

    // Cash/bank transfers and bank reconciliation.
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS cash_bank_transfers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        transfer_number VARCHAR(30) NOT NULL,
        transfer_date DATE NOT NULL,
        from_account_id INT NOT NULL,
        to_account_id INT NOT NULL,
        amount DECIMAL(15,2) NOT NULL,
        reference_no VARCHAR(100) NULL,
        notes TEXT NULL,
        journal_entry_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_cbt_number (tenant_id, transfer_number),
        INDEX idx_cbt_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS bank_reconciliations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        account_id INT NOT NULL,
        statement_date DATE NOT NULL,
        statement_balance DECIMAL(15,2) NOT NULL,
        opening_cleared_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
        cleared_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
        difference DECIMAL(15,2) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        notes TEXT NULL,
        completed_at DATETIME NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_br_tenant (tenant_id),
        INDEX idx_br_account (account_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS bank_reconciliation_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        reconciliation_id INT NOT NULL,
        journal_entry_line_id INT NOT NULL,
        amount DECIMAL(15,2) NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_bri_tenant (tenant_id),
        INDEX idx_bri_recon (reconciliation_id),
        INDEX idx_bri_line (journal_entry_line_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Journal reversals: posted entries are reversed (with a reason) instead of voided.
    console.log('Adding journal_entries.reverses_entry_id / reversal_reason columns...');
    for (const [col, ddl] of [
      ['reverses_entry_id', `ALTER TABLE journal_entries ADD COLUMN reverses_entry_id INT NULL COMMENT 'On a reversal entry: the original entry it reverses'`],
      ['reversal_reason', `ALTER TABLE journal_entries ADD COLUMN reversal_reason VARCHAR(500) NULL`],
    ]) {
      try {
        await db.sequelize.query(ddl);
        console.log(`  Added journal_entries.${col}`);
      } catch (e) {
        if (!isDuplicateSchemaError(e)) throw e;
        console.log(`  journal_entries.${col} already exists, skipping`);
      }
    }

    console.log('Adding payment_transactions.unapplied_amount column (advance/unapplied customer receipts)...');
    try {
      await db.sequelize.query(`ALTER TABLE payment_transactions ADD COLUMN unapplied_amount DECIMAL(15,2) NOT NULL DEFAULT 0`);
      console.log('  Added payment_transactions.unapplied_amount');
    } catch (e) {
      if (!isDuplicateSchemaError(e)) throw e;
      console.log('  payment_transactions.unapplied_amount already exists, skipping');
    }

    // -----------------------------------------------------------------------
    // Certificate Management Module (Green Certificate / Certificate of
    // Destruction / Certificate of Data Destruction / Carbon Footprint /
    // Destruction Report with Evidence). See src/database/migrations/
    // 20260930000000-create-certificate-module.js for the documentation copy
    // of this schema — this block is what the deploy process actually runs.
    // -----------------------------------------------------------------------
    console.log('Creating certificate_requests table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS certificate_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        grn_id INT NULL,
        deal_id INT NULL,
        company_name VARCHAR(200) NOT NULL,
        contact_person VARCHAR(150) NOT NULL,
        contact_no VARCHAR(30) NOT NULL,
        contact_email VARCHAR(150) NOT NULL,
        collection_date DATE NOT NULL,
        grn_no VARCHAR(50) NULL,
        material_waste_details TEXT NOT NULL,
        total_weight_quantity DECIMAL(15,2) NOT NULL DEFAULT 0,
        invoice_no VARCHAR(100) NULL,
        additional_notes TEXT NULL,
        destruction_report_variant ENUM('itemized_equipment','bulk_material') NULL,
        wds_ref_no VARCHAR(100) NULL,
        doc_ref VARCHAR(100) NULL,
        req_no VARCHAR(100) NULL,
        boe_no VARCHAR(100) NULL,
        barcode VARCHAR(100) NULL,
        requested_by INT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'pending_verification',
        verified_by INT NULL,
        verified_at DATETIME NULL,
        verification_notes TEXT NULL,
        material_type_id INT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_cr_tenant (tenant_id),
        INDEX idx_cr_status (status),
        INDEX idx_cr_grn (grn_id),
        CONSTRAINT fk_cr_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
        CONSTRAINT fk_cr_grn FOREIGN KEY (grn_id) REFERENCES grns(id) ON DELETE SET NULL,
        CONSTRAINT fk_cr_deal FOREIGN KEY (deal_id) REFERENCES deals(id) ON DELETE SET NULL,
        CONSTRAINT fk_cr_requested_by FOREIGN KEY (requested_by) REFERENCES users(id) ON DELETE SET NULL,
        CONSTRAINT fk_cr_verified_by FOREIGN KEY (verified_by) REFERENCES users(id) ON DELETE SET NULL,
        CONSTRAINT fk_cr_material_type FOREIGN KEY (material_type_id) REFERENCES material_types(id) ON DELETE SET NULL
      )
    `);

    console.log('Creating certificate_request_types table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS certificate_request_types (
        id INT AUTO_INCREMENT PRIMARY KEY,
        certificate_request_id INT NOT NULL,
        type ENUM('green_certificate','certificate_of_destruction','certificate_of_data_destruction','carbon_footprint','destruction_report_evidence') NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_crt_request (certificate_request_id),
        CONSTRAINT fk_crt_request FOREIGN KEY (certificate_request_id) REFERENCES certificate_requests(id) ON DELETE CASCADE
      )
    `);

    console.log('Creating certificate_request_attachments table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS certificate_request_attachments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        certificate_request_id INT NOT NULL,
        file_path VARCHAR(500) NOT NULL,
        file_name VARCHAR(255) NULL,
        file_type ENUM('grn_report','wds','destruction_photo','other') NOT NULL DEFAULT 'other',
        photo_stage ENUM('arrival','destruction_in_progress','other') NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_cra_request (certificate_request_id),
        CONSTRAINT fk_cra_request FOREIGN KEY (certificate_request_id) REFERENCES certificate_requests(id) ON DELETE CASCADE
      )
    `);

    console.log('Creating certificates table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS certificates (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        certificate_request_id INT NOT NULL,
        type ENUM('green_certificate','certificate_of_destruction','certificate_of_data_destruction','carbon_footprint','destruction_report_evidence') NOT NULL,
        certificate_number VARCHAR(60) NOT NULL,
        issued_date DATE NULL,
        pdf_path VARCHAR(500) NULL,
        generated_by INT NULL,
        co2_saved DECIMAL(15,2) NULL,
        liters_saved DECIMAL(15,2) NULL,
        kg_saved DECIMAL(15,2) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        UNIQUE KEY uq_cert_tenant_number (tenant_id, certificate_number),
        INDEX idx_cert_tenant (tenant_id),
        CONSTRAINT fk_cert_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
        CONSTRAINT fk_cert_request FOREIGN KEY (certificate_request_id) REFERENCES certificate_requests(id) ON DELETE CASCADE,
        CONSTRAINT fk_cert_generated_by FOREIGN KEY (generated_by) REFERENCES users(id) ON DELETE SET NULL
      )
    `);

    console.log('Creating certificate_items table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS certificate_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        certificate_id INT NOT NULL,
        sl_no INT NULL,
        description VARCHAR(255) NOT NULL,
        qty DECIMAL(15,2) NULL,
        unit VARCHAR(20) NULL DEFAULT 'nos',
        manufacturer VARCHAR(100) NULL,
        model_no VARCHAR(100) NULL,
        serial_no VARCHAR(100) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_ci_certificate (certificate_id),
        CONSTRAINT fk_ci_certificate FOREIGN KEY (certificate_id) REFERENCES certificates(id) ON DELETE CASCADE
      )
    `);

    console.log('Creating carbon_footprint_factors table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS carbon_footprint_factors (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        material_type_id INT NULL,
        co2_factor_per_ton DECIMAL(12,4) NOT NULL DEFAULT 50,
        liters_factor_per_ton DECIMAL(12,4) NOT NULL DEFAULT 100,
        kg_factor_per_ton DECIMAL(12,4) NOT NULL DEFAULT 500,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_cff_tenant (tenant_id),
        CONSTRAINT fk_cff_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
        CONSTRAINT fk_cff_material_type FOREIGN KEY (material_type_id) REFERENCES material_types(id) ON DELETE SET NULL
      )
    `);
    console.log('  Certificate module tables ready');

    console.log('Seeding tenant-wide default carbon_footprint_factors row (material_type_id = NULL) for existing tenants...');
    try {
      const [certTenants] = await db.sequelize.query('SELECT id FROM tenants');
      for (const t of certTenants || []) {
        const [[existingDefault]] = await db.sequelize.query(
          'SELECT id FROM carbon_footprint_factors WHERE tenant_id = ? AND material_type_id IS NULL LIMIT 1',
          { replacements: [t.id] }
        );
        if (!existingDefault) {
          await db.sequelize.query(
            `INSERT INTO carbon_footprint_factors (tenant_id, material_type_id, co2_factor_per_ton, liters_factor_per_ton, kg_factor_per_ton, created_at, updated_at)
             VALUES (?, NULL, 50, 100, 500, NOW(), NOW())`,
            { replacements: [t.id] }
          );
        }
      }
      console.log('  Default carbon footprint factor rows seeded');
    } catch (e) {
      console.warn('  Default carbon footprint factors seed:', e.message);
    }

    console.log('Seeding certificate permissions...');
    const certPerms = [
      ['certificates.read', 'Read Certificates', 'certificates', 'read', 'View certificate requests and issued certificates'],
      ['certificates.create', 'Create Certificate Requests', 'certificates', 'create', 'Submit certificate requests'],
      ['certificates.update', 'Update Certificate Requests', 'certificates', 'update', 'Edit certificate requests before the certificate is issued'],
      ['certificates.verify', 'Verify & Generate Certificates', 'certificates', 'verify', 'HR verification and certificate generation'],
      ['certificates.manage', 'Manage Certificate Settings', 'certificates', 'manage', 'Manage carbon footprint factors and certificate settings'],
    ];
    for (const [name, displayName, mod, act, desc] of certPerms) {
      try {
        await db.sequelize.query(
          `INSERT IGNORE INTO permissions (name, display_name, module, action, description) VALUES (?, ?, ?, ?, ?)`,
          { replacements: [name, displayName, mod, act, desc] }
        );
      } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  certificates perm:', e.message); }
    }

    console.log('Assigning certificates.read + certificates.create + certificates.update to sales, sales_manager...');
    {
      const [[readPerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'certificates.read' LIMIT 1`);
      const [[createPerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'certificates.create' LIMIT 1`);
      const [[updatePerm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = 'certificates.update' LIMIT 1`);
      for (const roleName of ['sales', 'sales_manager']) {
        const [[roleRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`, { replacements: [roleName] });
        if (roleRow?.id) {
          if (readPerm?.id) await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [roleRow.id, readPerm.id] });
          if (createPerm?.id) await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [roleRow.id, createPerm.id] });
          if (updatePerm?.id) await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [roleRow.id, updatePerm.id] });
          console.log(`  Assigned certificates.read/create/update to ${roleName}`);
        }
      }
    }

    console.log('Assigning full certificates.* to hr_manager, admin, tenant_admin, super_admin...');
    {
      const [allCertPerms] = await db.sequelize.query(`SELECT id FROM permissions WHERE name LIKE 'certificates.%'`);
      for (const roleName of ['hr_manager', 'admin', 'tenant_admin', 'super_admin']) {
        const [[roleRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = ? AND tenant_id IS NULL LIMIT 1`, { replacements: [roleName] });
        if (roleRow?.id) {
          for (const p of allCertPerms) {
            try {
              await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [roleRow.id, p.id] });
            } catch (e) { /* ignore */ }
          }
          console.log(`  Assigned certificates.* to ${roleName}`);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Work order task multi-assignee + evidence, deal certificate flags,
    // certificate request UoM (2026-10-10)
    // -----------------------------------------------------------------------
    console.log('Creating work_order_task_assignees table...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS work_order_task_assignees (
        id INT AUTO_INCREMENT PRIMARY KEY,
        task_id INT NOT NULL,
        user_id INT NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        UNIQUE KEY uniq_wota_task_user (task_id, user_id),
        INDEX idx_wota_task (task_id),
        INDEX idx_wota_user (user_id),
        CONSTRAINT fk_wota_task FOREIGN KEY (task_id) REFERENCES work_order_tasks(id) ON DELETE CASCADE,
        CONSTRAINT fk_wota_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    console.log('Backfilling work_order_task_assignees from work_order_tasks.assigned_to...');
    try {
      await db.sequelize.query(`
        INSERT IGNORE INTO work_order_task_assignees (task_id, user_id, created_at, updated_at)
        SELECT id, assigned_to, NOW(), NOW() FROM work_order_tasks WHERE assigned_to IS NOT NULL
      `);
    } catch (e) { console.warn('  backfill work_order_task_assignees:', e.message); }

    console.log('Adding certificate_required / required_certificate_types to deals...');
    try { await db.sequelize.query(`ALTER TABLE deals ADD COLUMN certificate_required TINYINT(1) NOT NULL DEFAULT 0`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  deals.certificate_required:', e.message); }
    try { await db.sequelize.query(`ALTER TABLE deals ADD COLUMN required_certificate_types JSON NULL`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  deals.required_certificate_types:', e.message); }

    console.log('Adding uom to certificate_requests...');
    try { await db.sequelize.query(`ALTER TABLE certificate_requests ADD COLUMN uom VARCHAR(20) NULL`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  certificate_requests.uom:', e.message); }

    console.log('Linking work_order_task_files to certificate_request_attachments (nullable source reference)...');
    try { await db.sequelize.query(`ALTER TABLE certificate_request_attachments ADD COLUMN source_task_file_id INT NULL`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  certificate_request_attachments.source_task_file_id:', e.message); }

    console.log('Adding collection_date_to to certificate_requests...');
    try { await db.sequelize.query(`ALTER TABLE certificate_requests ADD COLUMN collection_date_to DATE NULL AFTER collection_date`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  certificate_requests.collection_date_to:', e.message); }

    console.log('Assigning grn.read + operations.read + deals.read to hr_manager (certificate request creation needs a deal picker, and its GRN/work order links need to open)...');
    {
      const [[roleRow]] = await db.sequelize.query(`SELECT id FROM roles WHERE name = 'hr_manager' AND tenant_id IS NULL LIMIT 1`);
      if (roleRow?.id) {
        for (const permName of ['grn.read', 'operations.read', 'deals.read']) {
          const [[perm]] = await db.sequelize.query(`SELECT id FROM permissions WHERE name = ? LIMIT 1`, { replacements: [permName] });
          if (perm?.id) await db.sequelize.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`, { replacements: [roleRow.id, perm.id] });
        }
        console.log('  Assigned grn.read + operations.read + deals.read to hr_manager');
      }
    }

    console.log('Creating user_push_tokens table (mobile push notifications)...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS user_push_tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        token VARCHAR(255) NOT NULL,
        platform VARCHAR(20) NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        UNIQUE KEY uniq_upt_token (token),
        INDEX idx_upt_user (user_id),
        CONSTRAINT fk_upt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    console.log('Adding employee_documents.file_path_back (back-side scan of ID documents)...');
    try {
      await db.sequelize.query(`
        ALTER TABLE employee_documents
        ADD COLUMN file_path_back VARCHAR(500) NULL AFTER file_path
      `);
    } catch (e) {
      if (!isDuplicateSchemaError(e)) console.warn('  employee_documents.file_path_back add:', e.message);
    }

    // ── Inbound / Outbound modules (additive only) ────────────────────────────────────────────
    console.log('Ensuring outbound tables, GRN facility/comment columns, helpers and scheduling notes...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS storage_facilities (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        name VARCHAR(100) NOT NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_sf_name (tenant_id, name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    {
      const [tenantRows] = await db.sequelize.query('SELECT id FROM tenants');
      for (const tr of tenantRows) {
        for (const name of ['Sajha', 'DIC B03', 'DIC H09']) {
          await db.sequelize.query('INSERT IGNORE INTO storage_facilities (tenant_id, name) VALUES (?, ?)', { replacements: [tr.id, name] });
        }
      }
    }
    for (const [tbl, col, ddl] of [
      ['grns', 'storage_facility_id', 'INT NULL'],
      ['grns', 'driver_comment', 'TEXT NULL'],
      ['grns', 'disposed_without_facility', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['work_order_task_assignees', 'role', "VARCHAR(20) NOT NULL DEFAULT 'driver'"],
      ['quotations', 'pickup_request_note', 'TEXT NULL'],
      ['purchase_orders', 'pickup_request_note', 'TEXT NULL'],
    ]) {
      try { await db.sequelize.query(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${ddl}`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  ${tbl}.${col}:`, e.message); }
    }
    // Existing multi-assignee rows: the first assignee stays the driver, the others become helpers.
    await db.sequelize.query(`UPDATE work_order_task_assignees a JOIN work_order_tasks t ON t.id = a.task_id SET a.role = 'helper' WHERE t.assigned_to IS NOT NULL AND a.user_id <> t.assigned_to AND a.role = 'driver'`);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS outbounds (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        outbound_number VARCHAR(30) NOT NULL,
        grn_id INT NOT NULL,
        deal_id INT NULL,
        work_order_id INT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending_outbound',
        outbound_type VARCHAR(20) NULL,
        company_id INT NULL,
        supplier_id INT NULL,
        vehicle_no VARCHAR(50) NULL,
        person_in_charge VARCHAR(150) NULL,
        description TEXT NULL,
        gatepass_number VARCHAR(30) NULL,
        gatepass_date DATE NULL,
        inventory_released TINYINT(1) NOT NULL DEFAULT 0,
        notes TEXT NULL,
        requested_delivery_date DATE NULL,
        delivery_date_status VARCHAR(30) NULL,
        confirmed_delivery_date DATE NULL,
        delivery_reschedule_note TEXT NULL,
        delivery_notes TEXT NULL,
        delivery_requested_by INT NULL,
        completed_at DATETIME NULL,
        created_by INT NULL,
        updated_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_outbound_grn (tenant_id, grn_id),
        UNIQUE KEY uk_outbound_number (tenant_id, outbound_number),
        INDEX idx_outbound_status (tenant_id, status),
        INDEX idx_outbound_deal (deal_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS outbound_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        outbound_id INT NOT NULL,
        grn_item_id INT NULL,
        item_name VARCHAR(255) NOT NULL,
        material_type_id INT NULL,
        unit_of_measure VARCHAR(20) NULL DEFAULT 'kg',
        quantity DECIMAL(15,2) NOT NULL DEFAULT 0,
        unit_value DECIMAL(15,2) NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_oi_outbound (outbound_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS outbound_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        outbound_id INT NOT NULL,
        user_id INT NULL,
        action VARCHAR(40) NOT NULL,
        detail TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_oe_outbound (outbound_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS pickup_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        source_type VARCHAR(20) NOT NULL,
        source_id INT NOT NULL,
        request_type VARCHAR(20) NOT NULL DEFAULT 'pickup',
        company_name VARCHAR(255) NULL,
        contact_person VARCHAR(255) NULL,
        contact_phone VARCHAR(100) NULL,
        contact_email VARCHAR(255) NULL,
        request_date DATE NULL,
        request_time VARCHAR(20) NULL,
        location_type VARCHAR(20) NULL,
        location_address VARCHAR(500) NULL,
        gate_pass_required TINYINT(1) NULL,
        service_type VARCHAR(30) NULL,
        material_type VARCHAR(500) NULL,
        total_weight VARCHAR(100) NULL,
        truck_required LONGTEXT NULL,
        packing_type VARCHAR(30) NULL,
        labor_required TINYINT(1) NULL,
        labor_count INT NULL,
        wds_number VARCHAR(100) NULL,
        wds_food_type VARCHAR(20) NULL,
        dm_inspection_required TINYINT(1) NULL,
        pickup_note_required TINYINT(1) NULL,
        grn_required TINYINT(1) NULL,
        certificates LONGTEXT NULL,
        additional_notes TEXT NULL,
        requested_by VARCHAR(255) NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_pickup_request_source (tenant_id, source_type, source_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS pickup_note_details (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        task_id INT NOT NULL,
        note_number VARCHAR(50) NULL,
        pickup_date DATE NULL,
        vehicle_no VARCHAR(50) NULL,
        reference_no VARCHAR(100) NULL,
        pickup_type VARCHAR(20) NULL,
        service_type VARCHAR(100) NULL,
        service_offered VARCHAR(1000) NULL,
        customer_name VARCHAR(255) NULL,
        customer_address VARCHAR(500) NULL,
        contact_person VARCHAR(255) NULL,
        contact_no VARCHAR(100) NULL,
        email VARCHAR(255) NULL,
        special_request TEXT NULL,
        free_note TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_pickup_note_task (tenant_id, task_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS pickup_note_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        note_id INT NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        description VARCHAR(500) NULL,
        unit VARCHAR(30) NULL,
        weight_kg DECIMAL(14,3) NULL,
        INDEX idx_pni_note (note_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    console.log('Adding department (sales / operations) to companies and suppliers...');
    for (const tbl of ['companies', 'suppliers']) {
      try {
        await db.sequelize.query(`ALTER TABLE ${tbl} ADD COLUMN department VARCHAR(20) NOT NULL DEFAULT 'sales'`);
      } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  ${tbl}.department:`, e.message); }
    }
    console.log('Adding purchase_bill_reference to vendor_bills...');
    try {
      await db.sequelize.query('ALTER TABLE vendor_bills ADD COLUMN purchase_bill_reference VARCHAR(100) NULL');
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  vendor_bills.purchase_bill_reference:', e.message); }
    console.log('Adding per-item VAT flag (vat_applicable) to deal, proforma and tax invoice items...');
    for (const tbl of ['deal_items', 'proforma_invoice_items', 'tax_invoice_items']) {
      try {
        await db.sequelize.query(`ALTER TABLE ${tbl} ADD COLUMN vat_applicable TINYINT(1) NOT NULL DEFAULT 1`);
      } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  ${tbl}.vat_applicable:`, e.message); }
    }

    console.log('Adding currency to purchase orders, vendor bills and outbounds...');
    for (const tbl of ['purchase_orders', 'vendor_bills', 'outbounds', 'commissions']) {
      try {
        await db.sequelize.query(`ALTER TABLE ${tbl} ADD COLUMN currency VARCHAR(10) NOT NULL DEFAULT 'AED'`);
      } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  ${tbl}.currency:`, e.message); }
    }
    // Existing purchase orders printed the deal's currency, so keep that (only rows still on the AED default).
    try {
      await db.sequelize.query(`UPDATE purchase_orders po JOIN deals d ON d.id = po.deal_id SET po.currency = d.currency WHERE po.currency = 'AED' AND d.currency IS NOT NULL AND d.currency <> '' AND d.currency <> 'AED'`);
      await db.sequelize.query(`UPDATE vendor_bills b JOIN purchase_orders po ON po.id = b.purchase_order_id SET b.currency = po.currency WHERE b.currency = 'AED' AND po.currency <> 'AED'`);
      await db.sequelize.query(`UPDATE commissions c JOIN quotations q ON q.id = c.quotation_id SET c.currency = q.currency WHERE c.currency = 'AED' AND q.currency IS NOT NULL AND q.currency <> 'AED'`);
    } catch (e) { console.warn('  currency backfill:', e.message); }

    console.log('Adding quote expiry to quotations and photos to pickup requests...');
    try {
      await db.sequelize.query('ALTER TABLE quotations ADD COLUMN expiry_date DATE NULL');
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  quotations.expiry_date:', e.message); }
    try {
      await db.sequelize.query('ALTER TABLE pickup_requests ADD COLUMN photos LONGTEXT NULL');
    } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  pickup_requests.photos:', e.message); }

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS quotation_correction_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        quotation_id INT NOT NULL,
        requested_by INT NOT NULL,
        message TEXT NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'open',
        response_note TEXT NULL,
        responded_by INT NULL,
        responded_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_qcr_quotation (quotation_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Creating warehouse tracking tables...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS warehouse_tags (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        name VARCHAR(80) NOT NULL,
        tag_group VARCHAR(20) NOT NULL,
        blocks_processing TINYINT(1) NOT NULL DEFAULT 0,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_wh_tag (tenant_id, name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS warehouse_batches (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        batch_code VARCHAR(60) NOT NULL,
        receipt_code VARCHAR(60) NULL,
        parent_batch_id INT NULL,
        grn_id INT NULL,
        grn_item_id INT NULL,
        deal_id INT NULL,
        customer_name VARCHAR(255) NULL,
        item_name VARCHAR(255) NOT NULL,
        quantity DECIMAL(15,2) NOT NULL DEFAULT 0,
        unit_of_measure VARCHAR(20) NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'inspection_pending',
        location VARCHAR(120) NULL,
        handling_category VARCHAR(40) NULL,
        received_at DATETIME NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_wh_batch_code (tenant_id, batch_code),
        INDEX idx_wh_batch_grn_item (grn_item_id),
        INDEX idx_wh_batch_parent (parent_batch_id),
        INDEX idx_wh_batch_status (tenant_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS warehouse_batch_tags (
        batch_id INT NOT NULL,
        tag_id INT NOT NULL,
        PRIMARY KEY (batch_id, tag_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS warehouse_movements (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        batch_id INT NOT NULL,
        action VARCHAR(40) NOT NULL,
        quantity DECIMAL(15,2) NULL,
        from_status VARCHAR(30) NULL,
        to_status VARCHAR(30) NULL,
        from_location VARCHAR(120) NULL,
        to_location VARCHAR(120) NULL,
        notes TEXT NULL,
        user_id INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_wh_mv_batch (batch_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Terms & Conditions can hold long formatted text (pasted from Word): TEXT (64 KB) was too small and failed with a 500.
    try {
      await db.sequelize.query('ALTER TABLE terms_and_conditions MODIFY COLUMN content MEDIUMTEXT NOT NULL');
      await db.sequelize.query('ALTER TABLE terms_and_conditions MODIFY COLUMN title MEDIUMTEXT NOT NULL');
    } catch (e) { console.warn('  terms_and_conditions.content:', e.message); }

    // Operations mark GRN lines as "For IT technician"; the batch made from the line keeps the mark.
    for (const t of ['grn_items', 'warehouse_batches']) {
      try { await db.sequelize.query(`ALTER TABLE ${t} ADD COLUMN for_it_technician TINYINT(1) NOT NULL DEFAULT 0`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  ${t}.for_it_technician:`, e.message); }
    }

    // Hand-over columns: the model selects them, so they must exist before the backfill below runs.
    for (const col of ['handover_to INT NULL', 'handover_at DATETIME NULL', 'handover_by INT NULL']) {
      try { await db.sequelize.query(`ALTER TABLE warehouse_batches ADD COLUMN ${col}`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  warehouse_batches.${col.split(' ')[0]}:`, e.message); }
    }
    try {
      const made = await require('./src/services/warehouse.service').backfillFromGrns();
      if (made) console.log(`  Warehouse tracking: created ${made} batches from approved GRNs`);
    } catch (e) { console.warn('  warehouse backfill:', e.message); }

    // Which tags are printed on the gatepass, per line (NULL = the warehouse tags as they are).
    try { await db.sequelize.query('ALTER TABLE outbound_items ADD COLUMN pdf_tags TEXT NULL'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  outbound_items.pdf_tags:', e.message); }
    // Outbound entries are built from warehouse batches (not one per GRN).
    try { await db.sequelize.query('ALTER TABLE outbounds MODIFY grn_id INT NULL'); } catch (e) { console.warn('  outbounds.grn_id:', e.message); }
    try {
      const [idx] = await db.sequelize.query("SHOW INDEX FROM outbounds WHERE Key_name = 'uk_outbound_grn'");
      if (idx.length) await db.sequelize.query('ALTER TABLE outbounds DROP INDEX uk_outbound_grn, ADD INDEX idx_outbound_grn (tenant_id, grn_id)');
    } catch (e) { console.warn('  outbounds grn index:', e.message); }
    try { await db.sequelize.query('ALTER TABLE outbound_items ADD COLUMN warehouse_batch_id INT NULL, ADD INDEX idx_oi_batch (warehouse_batch_id)'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  outbound_items.warehouse_batch_id:', e.message); }

    restoreQuery();

    // Short GRN / batch / outbound / gatepass numbers: GRN-2026-0006 -> GRN-6, BATCH-2026-0006-1-A -> BATCH-6-1-A (also where quoted in notes).
    // Only old-style values match, so running this again changes nothing.
    console.log('Shortening GRN, batch, outbound and gatepass numbers...');
    const shortenSql = (tbl, col) => `UPDATE ${tbl} SET ${col} = REGEXP_REPLACE(${col}, '(GRN|BATCH|INW|OUT|GP)-20[0-9]{2}-0*([0-9]+)', ?) WHERE ${col} REGEXP '(GRN|BATCH|INW|OUT|GP)-20[0-9]{2}-[0-9]+'`;
    for (const [tbl, col] of [
      ['grns', 'grn_number'], ['outbounds', 'outbound_number'], ['outbounds', 'gatepass_number'], ['warehouse_batches', 'batch_code'], ['warehouse_batches', 'receipt_code'], ['warehouse_movements', 'notes'],
      ['outbound_events', 'detail'], ['certificate_requests', 'grn_no'], ['notifications', 'message'], ['notifications', 'title'],
    ]) {
      try {
        // The back-reference replacement is bound as a parameter so no escaping layer can eat its backslashes.
        const bs = String.fromCharCode(92);
        await db.sequelize.query(shortenSql(tbl, col), { replacements: [`${bs}1-${bs}2`] });
      } catch (e) { console.warn(`  shorten ${tbl}.${col}:`, e.message); }
    }

    // Batch codes name the item instead of its line number: BATCH-5-1 -> BATCH-5-laptop, BATCH-5-1-A -> BATCH-5-laptop-A.
    // Only codes still ending in a line number match, so running this again changes nothing.
    console.log('Renaming batch codes to use the item name...');
    try {
      const slug = (name) => String(name || 'item').split(/\s+[-–]\s+/)[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'item';
      const [olds] = await db.sequelize.query("SELECT id, batch_code, item_name FROM warehouse_batches WHERE parent_batch_id IS NULL AND grn_id IS NOT NULL AND batch_code REGEXP '^BATCH-[0-9]+-' ORDER BY grn_id, id");
      const taken = new Set((await db.sequelize.query('SELECT batch_code FROM warehouse_batches', { type: db.sequelize.QueryTypes.SELECT })).map((r) => r.batch_code));
      let renamed = 0;
      for (const b of olds) {
        const tail = b.batch_code.match(/^BATCH-([0-9]+)-/)[1];
        const base = `BATCH-${tail}-${slug(b.item_name)}`;
        if (b.batch_code === base || new RegExp('^' + base + '-[0-9]+$').test(b.batch_code)) continue; // already named after the item
        taken.delete(b.batch_code);
        let next = base;
        for (let n = 2; taken.has(next); n += 1) next = `${base}-${n}`;
        taken.add(next);
        renamed += 1;
        await db.sequelize.query('UPDATE warehouse_batches SET batch_code = CONCAT(?, SUBSTRING(batch_code, ?)) WHERE id = ? OR (parent_batch_id = ? AND batch_code LIKE ?)', { replacements: [next, b.batch_code.length + 1, b.id, b.id, `${b.batch_code}-%`] });
        // The same code quoted in notes / events / notifications (whole code only: not followed by another digit).
        const re = `${b.batch_code}([^0-9]|$)`;
        for (const [tbl, col] of [['warehouse_movements', 'notes'], ['outbound_events', 'detail'], ['notifications', 'message'], ['notifications', 'title']]) {
          try {
            await db.sequelize.query(`UPDATE ${tbl} SET ${col} = REGEXP_REPLACE(${col}, ?, ?) WHERE ${col} REGEXP ?`, { replacements: [re, next + String.fromCharCode(92) + '1', re] });
          } catch (e) { console.warn(`  rename ${tbl}.${col}:`, e.message); }
        }
      }
      console.log(`  ${renamed} batch code(s) renamed`);
    } catch (e) { console.warn('  batch rename:', e.message); }

    // outbound.read / outbound.update may already exist from an older seed, so the catalog's "inherit" rule does
    // not grant them. One time only (so later edits in the Roles screen are never overridden), give them to every
    // role that already holds the GRN equivalent. Runs after restoreQuery() because role_permissions writes are
    // otherwise skipped once access control is initialised.
    {
      const [[held]] = await db.sequelize.query(
        `SELECT COUNT(*) AS n FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id JOIN roles r ON r.id = rp.role_id
          WHERE p.name IN ('outbound.read', 'outbound.update') AND r.name NOT IN ('admin', 'tenant_admin', 'super_admin')`
      );
      if (!Number(held.n)) {
        for (const [fromPerm, toPerm] of [['grn.read', 'outbound.read'], ['grn.update', 'outbound.update']]) {
          await db.sequelize.query(
            `INSERT IGNORE INTO role_permissions (role_id, permission_id)
             SELECT DISTINCT rp.role_id, po.id
               FROM role_permissions rp
               JOIN permissions pg ON pg.id = rp.permission_id AND pg.name = ?
               JOIN permissions po ON po.name = ?`,
            { replacements: [fromPerm, toPerm] }
          );
        }
        console.log('  Granted outbound.read / outbound.update to roles that hold the GRN permissions');
      }
    }

    // Operations keeps its own clients and vendors, so its roles need the client / vendor permissions. Granted
    // once only (flag row), so later edits in the Roles screen are never overridden.
    {
      await db.sequelize.query('CREATE TABLE IF NOT EXISTS one_time_flags (name VARCHAR(100) PRIMARY KEY, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
      const [[flag]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'ops_clients_vendors_permissions'");
      if (!Number(flag.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT r.id, p.id FROM roles r JOIN permissions p
            WHERE r.name IN ('operations_manager', 'operations')
              AND p.name IN ('companies.read', 'companies.create', 'companies.update', 'suppliers.read', 'suppliers.create', 'suppliers.update')`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('ops_clients_vendors_permissions')");
        console.log('  Granted client / vendor permissions to the operations roles');
      }
    }

    // Operations must be able to fully manage their own clients, vendors and the contacts on them (including delete),
    // so they never hit "Insufficient permissions". Also granted once only.
    {
      const [[flag2]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'ops_clients_vendors_full_crud'");
      if (!Number(flag2.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT r.id, p.id FROM roles r JOIN permissions p
            WHERE r.name IN ('operations_manager', 'operations', 'Operations Team')
              AND p.name IN ('companies.read', 'companies.create', 'companies.update', 'companies.delete',
                             'suppliers.read', 'suppliers.create', 'suppliers.update', 'suppliers.delete',
                             'contacts.read', 'contacts.create', 'contacts.update', 'contacts.delete')`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('ops_clients_vendors_full_crud')");
        console.log('  Granted full client / vendor / contact permissions to the operations roles');
      }
    }

    console.log('Creating asset tables...');
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS assets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        asset_code VARCHAR(40) NOT NULL,
        warehouse_batch_id INT NOT NULL,
        grn_id INT NULL,
        grn_item_id INT NULL,
        material_type_id INT NULL,
        item_name VARCHAR(255) NOT NULL,
        make VARCHAR(255) NULL,
        model VARCHAR(255) NULL,
        serial_number VARCHAR(120) NULL,
        condition_grade VARCHAR(2) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'in_stock',
        location VARCHAR(120) NULL,
        specs LONGTEXT NULL,
        notes TEXT NULL,
        created_by INT NULL,
        updated_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_asset_code (tenant_id, asset_code),
        INDEX idx_asset_status (tenant_id, status),
        INDEX idx_asset_batch (warehouse_batch_id),
        INDEX idx_asset_serial (tenant_id, serial_number)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS asset_photos (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        asset_id INT NOT NULL,
        image_url VARCHAR(500) NOT NULL,
        original_name VARCHAR(255) NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_asset_photo (asset_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS asset_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        asset_id INT NOT NULL,
        action VARCHAR(30) NOT NULL,
        notes TEXT NULL,
        user_id INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_asset_event (asset_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log('Setting up dynamic access control (catalog, scopes, field rules, overrides)...');
    await require('./src/database/accessControl.setup').ensureAccessControl(db.sequelize, console.log);
    try { await db.sequelize.query('ALTER TABLE role_data_scopes MODIFY scope VARCHAR(255) NOT NULL'); } catch (e) { console.warn('  role_data_scopes.scope:', e.message); }

    // Administrators can do everything inside their company: give admin and tenant_admin every catalog permission
    // (the platform-wide super admin dashboard excepted). Runs on every deploy so new permissions are included.
    await db.sequelize.query(
      `INSERT IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r JOIN permissions p
        WHERE r.name IN ('admin', 'tenant_admin') AND p.is_catalog = 1 AND p.name <> 'dashboard.view_super_admin'`
    );
    console.log('  Administrator roles hold every permission');

    // IT Technician: full access to material tracking, read-only on GRNs. Created once per company; if the role
    // already exists (or was edited / renamed in the Roles screen later) it is left exactly as it is.
    console.log('Ensuring the IT Technician role...');
    try {
      const [tenants] = await db.sequelize.query('SELECT id FROM tenants');
      const grants = ['warehouse.read', 'warehouse.update', 'grn.read'];
      let created = 0;
      for (const t of tenants) {
        const [[have]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM roles WHERE name = 'it_technician' AND (tenant_id = ? OR tenant_id IS NULL)", { replacements: [t.id] });
        if (Number(have.n)) continue;
        const role = await db.Role.create({
          tenant_id: t.id, name: 'it_technician', display_name: 'IT Technician',
          description: 'Full access to material tracking (tags, locations, holds, splits) and read-only access to GRNs',
          is_system_role: false, status: 'active',
        });
        await db.sequelize.query(
          'INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, p.id FROM permissions p WHERE p.name IN (?)',
          { replacements: [role.id, grants] }
        );
        // Sees no client / deal / quotation records (own records only, and this role owns none) and no prices.
        await db.RoleDataScope.create({ role_id: role.id, module_key: 'crm_records', scope: 'own' });
        await db.RoleFieldRule.create({ role_id: role.id, field_group: 'financials', visible: false });
        // Material tracking: Electronic only (editable later under Roles > Data scope).
        const [[electronic]] = await db.sequelize.query("SELECT id FROM material_types WHERE LOWER(value) = 'electronic' OR LOWER(display_name) = 'electronic' ORDER BY id LIMIT 1");
        if (electronic) await db.RoleDataScope.create({ role_id: role.id, module_key: 'warehouse_material_types', scope: String(electronic.id) });
        else console.warn('  Electronic material type not found: the IT Technician role has no material type limit yet');
        created += 1;
      }
      console.log(`  ${created} IT Technician role(s) created`);
    } catch (e) { console.warn('  IT Technician role:', e.message); }

    // Existing IT Technician roles get the Assets module. Once only, so later edits in the Roles screen are kept.
    {
      const [[done]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'it_technician_assets'");
      if (!Number(done.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT r.id, p.id FROM roles r JOIN permissions p
            WHERE r.name = 'it_technician' AND p.name IN ('assets.read', 'assets.create', 'assets.update')`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('it_technician_assets')");
        console.log('  Granted the Assets module to the IT Technician role');
      }
    }

    // Asset sales: price, buyer, date and the outbound they left on. Outbound lines can now be single assets.
    for (const col of [
      'sale_price DECIMAL(15,2) NULL', 'sale_currency VARCHAR(10) NULL', 'buyer_company_id INT NULL',
      'sold_at DATETIME NULL', 'sold_by INT NULL', 'outbound_id INT NULL',
    ]) {
      try { await db.sequelize.query(`ALTER TABLE assets ADD COLUMN ${col}`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  assets.${col.split(' ')[0]}:`, e.message); }
    }
    try { await db.sequelize.query('ALTER TABLE assets ADD INDEX idx_asset_sold (tenant_id, sold_at)'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  assets.idx_asset_sold:', e.message); }
    try { await db.sequelize.query('ALTER TABLE outbound_items ADD COLUMN asset_id INT NULL, ADD INDEX idx_oi_asset (asset_id)'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  outbound_items.asset_id:', e.message); }

    // ─── Fleet & vehicle management ─────────────────────────────────────────────
    console.log('Creating fleet tables...');
    const fleetTables = [
      `CREATE TABLE IF NOT EXISTS fleet_lookups (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        kind VARCHAR(30) NOT NULL,
        name VARCHAR(100) NOT NULL,
        value VARCHAR(100) NULL,
        display_order INT NOT NULL DEFAULT 0,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_fleet_lookup (tenant_id, kind)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        code VARCHAR(20) NOT NULL,
        plate_number VARCHAR(30) NOT NULL,
        plate_source VARCHAR(40) NULL,
        plate_code VARCHAR(10) NULL,
        make VARCHAR(100) NULL,
        model VARCHAR(100) NULL,
        year INT NULL,
        color VARCHAR(40) NULL,
        vin VARCHAR(60) NULL,
        engine_no VARCHAR(60) NULL,
        vehicle_type VARCHAR(60) NULL,
        fuel_type VARCHAR(40) NULL,
        ownership VARCHAR(20) NOT NULL DEFAULT 'owned',
        lessor VARCHAR(150) NULL,
        lease_end DATE NULL,
        capacity_kg DECIMAL(12,2) NULL,
        capacity_cbm DECIMAL(10,2) NULL,
        tank_litres DECIMAL(8,2) NULL,
        odometer DECIMAL(12,1) NOT NULL DEFAULT 0,
        base_facility_id INT NULL,
        default_driver_id INT NULL,
        purchase_date DATE NULL,
        purchase_price DECIMAL(15,2) NULL,
        photo_url VARCHAR(500) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'available',
        notes TEXT NULL,
        created_by INT NULL,
        updated_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_vehicle_code (tenant_id, code),
        INDEX idx_vehicle_status (tenant_id, status),
        INDEX idx_vehicle_plate (tenant_id, plate_number)
      )`,
      `CREATE TABLE IF NOT EXISTS fleet_drivers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        license_no VARCHAR(60) NULL,
        license_class VARCHAR(40) NULL,
        license_expiry DATE NULL,
        license_file VARCHAR(500) NULL,
        emergency_contact_name VARCHAR(150) NULL,
        emergency_contact_phone VARCHAR(40) NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_fleet_driver (tenant_id, user_id)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_documents (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        doc_type VARCHAR(60) NOT NULL,
        doc_number VARCHAR(100) NULL,
        issuer VARCHAR(150) NULL,
        issue_date DATE NULL,
        expiry_date DATE NULL,
        remind_days INT NOT NULL DEFAULT 30,
        file_url VARCHAR(500) NULL,
        file_name VARCHAR(255) NULL,
        notes TEXT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vdoc_vehicle (vehicle_id),
        INDEX idx_vdoc_expiry (tenant_id, expiry_date)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_driver_assignments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        driver_id INT NOT NULL,
        from_date DATE NOT NULL,
        to_date DATE NULL,
        note VARCHAR(255) NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_vassign_vehicle (vehicle_id),
        INDEX idx_vassign_driver (driver_id)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_trips (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        driver_id INT NULL,
        purpose VARCHAR(20) NOT NULL DEFAULT 'pickup',
        work_order_task_id INT NULL,
        outbound_id INT NULL,
        title VARCHAR(255) NULL,
        from_location VARCHAR(255) NULL,
        to_location VARCHAR(255) NULL,
        planned_start DATETIME NULL,
        planned_end DATETIME NULL,
        actual_start DATETIME NULL,
        actual_end DATETIME NULL,
        start_odometer DECIMAL(12,1) NULL,
        end_odometer DECIMAL(12,1) NULL,
        distance_km DECIMAL(10,1) NULL,
        load_qty VARCHAR(80) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'planned',
        notes TEXT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vtrip_vehicle (vehicle_id, planned_start),
        INDEX idx_vtrip_driver (driver_id),
        INDEX idx_vtrip_task (work_order_task_id),
        INDEX idx_vtrip_outbound (outbound_id),
        INDEX idx_vtrip_status (tenant_id, status)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_fuel_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        driver_id INT NULL,
        trip_id INT NULL,
        fuel_date DATE NOT NULL,
        odometer DECIMAL(12,1) NULL,
        litres DECIMAL(10,2) NOT NULL,
        price_per_litre DECIMAL(10,3) NULL,
        net_amount DECIMAL(15,2) NULL,
        vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        station VARCHAR(150) NULL,
        payment_method VARCHAR(60) NULL,
        full_tank TINYINT(1) NOT NULL DEFAULT 1,
        receipt_url VARCHAR(500) NULL,
        receipt_name VARCHAR(255) NULL,
        notes TEXT NULL,
        accounts_status VARCHAR(20) NOT NULL DEFAULT 'pending',
        expense_id INT NULL,
        approved_by INT NULL,
        approved_at DATETIME NULL,
        rejection_reason TEXT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vfuel_vehicle (vehicle_id, fuel_date),
        INDEX idx_vfuel_status (tenant_id, accounts_status)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_service_plans (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        name VARCHAR(120) NOT NULL,
        every_km INT NULL,
        every_months INT NULL,
        last_done_date DATE NULL,
        last_done_km DECIMAL(12,1) NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vplan_vehicle (vehicle_id)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_service_records (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        plan_id INT NULL,
        service_type VARCHAR(60) NOT NULL,
        workshop VARCHAR(150) NULL,
        supplier_id INT NULL,
        service_date DATE NOT NULL,
        odometer DECIMAL(12,1) NULL,
        description TEXT NULL,
        parts_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
        labour_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
        vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        invoice_url VARCHAR(500) NULL,
        invoice_name VARCHAR(255) NULL,
        downtime_start DATETIME NULL,
        downtime_end DATETIME NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'scheduled',
        accounts_status VARCHAR(20) NOT NULL DEFAULT 'draft',
        expense_id INT NULL,
        approved_by INT NULL,
        approved_at DATETIME NULL,
        rejection_reason TEXT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vsvc_vehicle (vehicle_id, service_date),
        INDEX idx_vsvc_status (tenant_id, status),
        INDEX idx_vsvc_acc (tenant_id, accounts_status)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_other_costs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        driver_id INT NULL,
        category VARCHAR(60) NOT NULL,
        cost_date DATE NOT NULL,
        amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        vat_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        reference VARCHAR(120) NULL,
        description VARCHAR(500) NULL,
        file_url VARCHAR(500) NULL,
        file_name VARCHAR(255) NULL,
        accounts_status VARCHAR(20) NOT NULL DEFAULT 'pending',
        expense_id INT NULL,
        approved_by INT NULL,
        approved_at DATETIME NULL,
        rejection_reason TEXT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vcost_vehicle (vehicle_id, cost_date),
        INDEX idx_vcost_acc (tenant_id, accounts_status)
      )`,
      `CREATE TABLE IF NOT EXISTS vehicle_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        vehicle_id INT NOT NULL,
        action VARCHAR(30) NOT NULL,
        notes TEXT NULL,
        user_id INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_vevent_vehicle (vehicle_id)
      )`,
      `CREATE TABLE IF NOT EXISTS fleet_alert_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        alert_key VARCHAR(120) NOT NULL,
        sent_on DATE NOT NULL,
        UNIQUE KEY uq_fleet_alert (tenant_id, alert_key, sent_on)
      )`,
    ];
    for (const sql of fleetTables) await db.sequelize.query(`${sql} ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    try { await db.sequelize.query('ALTER TABLE work_order_tasks ADD COLUMN vehicle_id INT NULL'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  work_order_tasks.vehicle_id:', e.message); }
    try { await db.sequelize.query('ALTER TABLE outbounds ADD COLUMN vehicle_id INT NULL'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  outbounds.vehicle_id:', e.message); }

    // Certificates print the client's address.
    try { await db.sequelize.query('ALTER TABLE certificate_requests ADD COLUMN company_address VARCHAR(500) NULL'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  certificate_requests.company_address:', e.message); }

    // Rented labour (not ERP users) and rented vehicles recorded on a work-order task.
    for (const col of ['rental_labours TEXT NULL', 'rental_vehicles TEXT NULL']) {
      try { await db.sequelize.query(`ALTER TABLE work_order_tasks ADD COLUMN ${col}`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  work_order_tasks.${col.split(' ')[0]}:`, e.message); }
    }

    // Purchase quotation lines can be marked "No VAT" like the deal lines they come from.
    try { await db.sequelize.query('ALTER TABLE purchase_order_items ADD COLUMN vat_applicable TINYINT(1) NOT NULL DEFAULT 1'); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn('  purchase_order_items.vat_applicable:', e.message); }

    // Operations hand a batch of material over to an IT Technician.
    for (const col of ['handover_to INT NULL', 'handover_at DATETIME NULL', 'handover_by INT NULL']) {
      try { await db.sequelize.query(`ALTER TABLE warehouse_batches ADD COLUMN ${col}`); } catch (e) { if (!isDuplicateSchemaError(e)) console.warn(`  warehouse_batches.${col.split(' ')[0]}:`, e.message); }
    }

    // The Inventory Dashboard has its own permission: everyone who sees material tracking keeps it once, except the IT Technician.
    {
      const [[done]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'warehouse_dashboard_grant'");
      if (!Number(done.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT DISTINCT rp.role_id, dash.id
             FROM role_permissions rp
             JOIN permissions src ON src.id = rp.permission_id AND src.name IN ('warehouse.read', 'grn.read')
             JOIN permissions dash ON dash.name = 'warehouse.dashboard'
             JOIN roles r ON r.id = rp.role_id AND r.name <> 'it_technician'`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('warehouse_dashboard_grant')");
        console.log('  Granted the Inventory Dashboard permission (not to the IT Technician role)');
      }
    }

    // Handing material over to the IT Technician is for operations: everyone who manages material tracking keeps it once, except the IT Technician.
    {
      const [[done]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'warehouse_handover_grant'");
      if (!Number(done.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT DISTINCT rp.role_id, ho.id
             FROM role_permissions rp
             JOIN permissions src ON src.id = rp.permission_id AND src.name IN ('warehouse.update', 'grn.update')
             JOIN permissions ho ON ho.name = 'warehouse.handover'
             JOIN roles r ON r.id = rp.role_id AND r.name <> 'it_technician'`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('warehouse_handover_grant')");
        console.log('  Granted the Handover permission (not to the IT Technician role)');
      }
    }

    // The Operations menu (GRN, Outbound, Inventory) stays for every role that had it, except the sales roles: their GRNs open from the deal page.
    {
      const [[done]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'operations_menu_grant'");
      if (!Number(done.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT DISTINCT rp.role_id, menu.id
             FROM role_permissions rp
             JOIN permissions src ON src.id = rp.permission_id AND src.name IN ('grn.read', 'outbound.read', 'warehouse.read', 'warehouse.dashboard')
             JOIN permissions menu ON menu.name = 'operations.menu'
             JOIN roles r ON r.id = rp.role_id AND r.name NOT IN ('sales', 'sales_manager', 'sales_executive', 'junior_sales')`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('operations_menu_grant')");
        console.log('  Granted the Operations menu switch (not to the sales roles)');
      }
    }

    // Deals whose collection details are still empty take them from the pickup request (fills empty values only).
    for (const [type, table] of [['quotation', 'quotations'], ['purchase_order', 'purchase_orders']]) {
      try {
        await db.sequelize.query(
          `UPDATE deals d
             JOIN ${table} s ON s.deal_id = d.id
             JOIN pickup_requests pr ON pr.source_type = '${type}' AND pr.source_id = s.id AND pr.tenant_id = d.tenant_id
             SET d.pickup_location = IF(COALESCE(d.pickup_location, '') = '' AND COALESCE(pr.location_address, '') <> '', pr.location_address, d.pickup_location),
                 d.pickup_contact_name = IF(COALESCE(d.pickup_contact_name, '') = '' AND COALESCE(pr.contact_person, '') <> '', pr.contact_person, d.pickup_contact_name),
                 d.pickup_contact_number = IF(COALESCE(d.pickup_contact_number, '') = '' AND COALESCE(pr.contact_phone, '') <> '', pr.contact_phone, d.pickup_contact_number)`
        );
      } catch (e) { console.warn(`  deal collection details from ${type} pickup requests:`, e.message); }
    }

    // Operations managers get the Fleet module once. Later edits in the Roles screen are kept.
    {
      const [[done]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM one_time_flags WHERE name = 'ops_manager_fleet'");
      if (!Number(done.n)) {
        await db.sequelize.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT r.id, p.id FROM roles r JOIN permissions p
            WHERE r.name = 'operations_manager' AND p.name IN ('fleet.read', 'fleet.create', 'fleet.update', 'fleet.delete')`
        );
        await db.sequelize.query("INSERT IGNORE INTO one_time_flags (name) VALUES ('ops_manager_fleet')");
        console.log('  Granted the Fleet module to the Operations Manager role');
      }
    }

    console.log('✅ Migration completed successfully!');
    process.exit(0);
  } catch (error) {
    console.error('❌ Migration failed:', error.message);
    process.exit(1);
  }
}

runMigration();
