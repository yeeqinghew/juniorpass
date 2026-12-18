CREATE DATABASE juniorPASS;

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

DROP TABLE IF EXISTS listing_activity_categories CASCADE;
DROP TABLE IF EXISTS partner_activity_categories CASCADE;
DROP TABLE IF EXISTS activity_categories CASCADE;
DROP TABLE IF EXISTS users CASCADE;
DROP TABLE IF EXISTS children CASCADE;
DROP TABLE IF EXISTS parents CASCADE;
DROP TABLE IF EXISTS listings CASCADE;
DROP TABLE IF EXISTS transactions CASCADE;
DROP TABLE IF EXISTS partners CASCADE;
DROP TABLE IF EXISTS reviews CASCADE;
DROP TABLE IF EXISTS admins CASCADE;
DROP TABLE IF EXISTS ageGroups CASCADE;
DROP TABLE IF EXISTS categoriesListings CASCADE;
DROP TABLE IF EXISTS packageTypes CASCADE;
DROP TABLE IF EXISTS outlets CASCADE;
DROP TABLE IF EXISTS listingOutlets CASCADE;
DROP TABLE IF EXISTS schedules CASCADE;
DROP TABLE IF EXISTS partnerForms CASCADE;
DROP TABLE IF EXISTS password_resets CASCADE;
DROP TABLE IF EXISTS passwordResets CASCADE;
DROP TABLE IF EXISTS otpRequests CASCADE;
DROP TABLE IF EXISTS bookings CASCADE;
DROP TABLE IF EXISTS notifications CASCADE;
DROP TABLE IF EXISTS referral_email_invitations CASCADE;
DROP TABLE IF EXISTS referral_codes CASCADE;
DROP TABLE IF EXISTS referrals CASCADE;

DROP TYPE IF EXISTS user_types CASCADE;
DROP TYPE IF EXISTS methods CASCADE;
DROP TYPE IF EXISTS genders CASCADE;
DROP TYPE IF EXISTS categories CASCADE;
DROP TYPE IF EXISTS package_types CASCADE;
DROP TYPE IF EXISTS transaction_types CASCADE;
DROP TYPE IF EXISTS age_groups CASCADE;

CREATE OR REPLACE FUNCTION trigger_set_timestamp ()
    RETURNS TRIGGER
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$
LANGUAGE plpgsql;

CREATE TYPE user_types AS ENUM ('parent', 'child');
CREATE TYPE methods AS ENUM('email', 'gmail', 'singpass');
CREATE TYPE genders AS ENUM('M', 'F');
CREATE TYPE categories AS ENUM('Sports', 'Music');
CREATE TYPE package_types AS ENUM('trial', 'pay-as-you-go', 'short-term', 'full-term');
CREATE TYPE transaction_types AS ENUM('CREDIT', 'DEBIT');
CREATE TYPE age_groups AS ENUM ('infant', 'toddler', 'preschooler', 'above-7');
CREATE TYPE payment_status AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

CREATE TABLE users (
    user_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(100),
    email VARCHAR(255) UNIQUE NOT NULL,
    password VARCHAR(255),
    phone_number VARCHAR(8) UNIQUE,
    user_type user_types,
    method methods NOT NULL DEFAULT 'email', -- login method used
    singpass_sub VARCHAR(255) UNIQUE,
    credit INTEGER NOT NULL DEFAULT 0,
    credit_expires_at TIMESTAMPTZ,
    display_picture VARCHAR(255),
    is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
    suspended_at TIMESTAMPTZ,
    suspension_expires_at TIMESTAMPTZ,
    suspension_reason TEXT,
    hide_first_topup_promo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

-- automate updated_at timestamp on update
CREATE TRIGGER set_timestamp_users
    BEFORE UPDATE ON users
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE parents (
    parent_id uuid PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE TABLE children (
    child_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    parent_id uuid REFERENCES parents(parent_id) ON DELETE CASCADE,
    name VARCHAR(100),
    date_of_birth DATE NOT NULL,
    gender genders NOT NULL,
    special_notes TEXT,
    emergency_contact_name VARCHAR(100),
    emergency_contact_relationship VARCHAR(60),
    emergency_contact_phone VARCHAR(30),
    authorized_pickups JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(authorized_pickups) = 'array'),
    safety_updated_at TIMESTAMPTZ
);

-- a helper function to caclulate age from dob
CREATE OR REPLACE FUNCTION calculate_age(dob DATE)
RETURNS INTEGER AS $$
BEGIN
    RETURN EXTRACT(YEAR FROM AGE(CURRENT_DATE, dob));
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE VIEW children_with_age AS
SELECT
    child_id,
    parent_id,
    name,
    date_of_birth,
    calculate_age(date_of_birth) AS age,
    gender,
    special_notes,
    emergency_contact_name,
    emergency_contact_relationship,
    emergency_contact_phone,
    authorized_pickups,
    safety_updated_at
FROM children;

CREATE TABLE referral_codes (
    id SERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    code VARCHAR(10) UNIQUE NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
);

-- speeds up fetching a user's referral code by user_id
CREATE INDEX idx_referral_codes_user on referral_codes(user_id);

CREATE TABLE referral_email_invitations (
    referral_email_invitation_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    sender_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    recipient_email VARCHAR(254) NOT NULL,
    recipient_name VARCHAR(120) NOT NULL,
    referral_code VARCHAR(10) NOT NULL REFERENCES referral_codes(code) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'failed')),
    provider_message_id VARCHAR(255),
    failure_reason VARCHAR(500),
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (recipient_email = LOWER(TRIM(recipient_email)))
);

CREATE INDEX referral_email_invitations_sender_recipient_sent_idx
    ON referral_email_invitations(sender_id, recipient_email, sent_at DESC);

CREATE TABLE referrals (
    id SERIAL PRIMARY KEY,
    referrer_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    referee_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL DEFAULT 'pending', -- pending, completed, expired, cancelled
    completed_at TIMESTAMP,  -- When referral was completed
    rewarded_payment_request_id UUID,
    rewarded_booking_id UUID,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    expired_at TIMESTAMP     -- e.g. 30 days after created_at
);

CREATE UNIQUE INDEX referrals_one_active_per_referee_uidx
    ON referrals(referee_id)
    WHERE status IN ('pending', 'completed');

CREATE TRIGGER set_timestamp_referrals
    BEFORE UPDATE ON referrals
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

-- PARTNER PORTAL
CREATE TABLE partners (
    partner_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    partner_name VARCHAR(100) DEFAULT 'New Partner',
    email VARCHAR(255) UNIQUE NOT NULL,
    password VARCHAR(244) NOT NULL,
    description VARCHAR(1000) DEFAULT 'Profile setup in progress',
    website VARCHAR(1000),
    rating BIGINT DEFAULT 0,
    credit NUMERIC(12, 4) DEFAULT 0,  -- Unsettled partner credit balance
    picture VARCHAR(1000),
    contact_number VARCHAR(8),
    uen VARCHAR(10),
    uen_verification_status VARCHAR(24) CHECK (
      uen_verification_status IS NULL OR
      uen_verification_status IN ('MATCHED', 'INACTIVE', 'NOT_FOUND')
    ),
    uen_official_name TEXT,
    uen_entity_type TEXT,
    uen_registry_status TEXT,
    uen_verified_at TIMESTAMPTZ,
    uen_verification_snapshot JSONB,
    categories categories[],
    is_profile_complete BOOLEAN DEFAULT true,
    requires_password_change BOOLEAN DEFAULT false,
    is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
    suspended_at TIMESTAMPTZ,
    suspension_expires_at TIMESTAMPTZ,
    suspension_reason TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

-- For newly invited partners, these will be set to false and true respectively
-- Existing partners are marked as complete with no password change required
CREATE INDEX IF NOT EXISTS idx_partners_profile_complete ON partners(is_profile_complete);
CREATE INDEX IF NOT EXISTS idx_partners_password_change ON partners(requires_password_change);
CREATE INDEX IF NOT EXISTS idx_partners_uen ON partners(uen) WHERE uen IS NOT NULL;

CREATE TRIGGER set_timestamp_partners
    BEFORE UPDATE ON partners
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

-- If migrating an existing database, run this to add the credit column:
-- ALTER TABLE partners ADD COLUMN IF NOT EXISTS credit INTEGER DEFAULT 0;

INSERT INTO partners(partner_name, email, password, description, website, picture, contact_number, categories, created_at)
    VALUES
    ('SG Basketball', 'admin@sgbasketball.com', '$2b$10$tk2dxadGFGRMGsj3mjJr2OQ4VpsxvS7cSvajbTUbRJIchUOvYOAGO', 'SG Basketball Pte Ltd is the leading service provider for basketball in Singapore. Our programs and events cater for players of all ages, from beginner to advanced levels. Our coaches and tournament organizers are passionate about ensuring that every participant has a positive experience - and that their sport experience enriches their lives.', 
     'https://www.sgbasketball.com/', 'https://images.squarespace-cdn.com/content/v1/5ad0064b31d4df14309baeb5/1561030353172-ES8S0PN75WS044UIWCDT/SGBASKETBALL.png?format=1500w', '98763456', '{"Sports"}', CURRENT_TIMESTAMP)
 
    , ('Swim Werks', 'sales@swimwerks.com.sg', '$2b$10$tk2dxadGFGRMGsj3mjJr2OQ4VpsxvS7cSvajbTUbRJIchUOvYOAGO', 'Swimwerks is a trusted provider of lifeguard services for various organisations in Singapore, playing a key role in ensuring the safety of thousands of swimmers across a multitude of contexts, from the open seas to hotel swimming pools.', 
     'https://swimwerks.com.sg/', 'https://swimwerks.com.sg/wp-content/uploads/2023/04/Swimwerks-Logo.png', '66986645', '{"Sports"}',CURRENT_TIMESTAMP)

    , ('Aureus Academy', 'contact@areusacademy.com', '$2b$10$tk2dxadGFGRMGsj3mjJr2OQ4VpsxvS7cSvajbTUbRJIchUOvYOAGO', 'Aureus Academy is Singapore''s fastest growing music school with over 18,000 students enrolled between all our schools.', 
     'https://www.aureusacademy.com/', 'https://w7.pngwing.com/pngs/949/42/png-transparent-aureus-academy-at-northpoint-city-music-lesson-aureus-academy-at-eastpoint-others-text-trademark-logo.png', '65742231', '{"Music"}', CURRENT_TIMESTAMP)

    , ('Little Kickers', 'Singapore@littlekickers.sg', '$2b$10$tk2dxadGFGRMGsj3mjJr2OQ4VpsxvS7cSvajbTUbRJIchUOvYOAGO', 'The home of pre-school football we believe in something we call "Play not Push". It means teaching football in a fun, pressure-free environment. We want to give children a positive introduction to sport as a whole and have FUN along the way', 
     'https://www.littlekickers.sg/', 'https://pbs.twimg.com/profile_images/1205502044741742592/aA3NOOhs_400x400.jpg', '67890987', '{"Sports"}', CURRENT_TIMESTAMP)
    ;

CREATE TABLE listings (
    listing_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    partner_id uuid REFERENCES partners(partner_id) NOT NULL,
    listing_title VARCHAR(1000) NOT NULL,
    price INTEGER,
    credit INTEGER,
    description VARCHAR(5000),
    rating BIGINT NOT NULL DEFAULT 0,
    -- rating ON UPDATE CASCADE
    age_groups age_groups[] NOT NULL,
    images JSONB,
    registered_parents VARCHAR(500),
    active BOOLEAN,
    cancellation_notice_hours INTEGER NOT NULL DEFAULT 24 CHECK (cancellation_notice_hours BETWEEN 0 AND 720),
    refund_before_deadline_percent INTEGER NOT NULL DEFAULT 100 CHECK (refund_before_deadline_percent BETWEEN 0 AND 100),
    refund_after_deadline_percent INTEGER NOT NULL DEFAULT 0 CHECK (refund_after_deadline_percent BETWEEN 0 AND 100),
    makeup_allowed BOOLEAN NOT NULL DEFAULT false,
    makeup_notice_hours INTEGER NOT NULL DEFAULT 24 CHECK (makeup_notice_hours BETWEEN 0 AND 720),
    class_requirements VARCHAR(2000) NOT NULL DEFAULT '',
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TRIGGER set_timestamp_listings
    BEFORE UPDATE ON listings
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE outlets (
    outlet_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    partner_id uuid REFERENCES partners(partner_id) ON DELETE CASCADE,
    outlet_name VARCHAR(255),
    address VARCHAR(1000),
    nearest_mrt VARCHAR(200),
    description VARCHAR(5000),
    phone_number VARCHAR(30),
    images JSONB,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TRIGGER set_timestamp_outlets
    BEFORE UPDATE ON outlets
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE listingOutlets (
    listing_outlet_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    listing_id uuid REFERENCES listings(listing_id) ON DELETE CASCADE,
    outlet_id uuid REFERENCES outlets(outlet_id) ON DELETE CASCADE,
    UNIQUE (listing_id, outlet_id)
);

CREATE TABLE schedules (
    schedule_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    listing_outlet_id uuid REFERENCES listingOutlets(listing_outlet_id) ON DELETE CASCADE,
    schedule_group_id UUID REFERENCES schedule_groups(schedule_group_id) ON DELETE CASCADE,
    day TEXT CHECK (day IN ('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')),
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    slots INTEGER NOT NULL DEFAULT 10 CHECK (slots >= 1 AND slots <= 100),
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_schedules_schedule_group ON schedules(schedule_group_id);

CREATE TRIGGER set_timestamp_schedules
    BEFORE UPDATE ON schedules
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();


CREATE TABLE schedule_groups (
  schedule_group_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  listing_outlet_id UUID REFERENCES listingOutlets(listing_outlet_id) ON DELETE CASCADE NOT NULL,

  -- Package configuration (moved from schedules)
  package_types package_types[] NOT NULL DEFAULT ARRAY['pay-as-you-go']::package_types[],
  is_progressive BOOLEAN DEFAULT false,
  capacity INTEGER CHECK (capacity BETWEEN 1 AND 100),
  CONSTRAINT progressive_capacity_required
    CHECK (NOT is_progressive OR capacity IS NOT NULL),

  -- Full-term package config
  full_term_start_date TIMESTAMP,
  full_term_class_count INTEGER CHECK (full_term_class_count > 0),
  short_term_class_count INTEGER CHECK (short_term_class_count > 0),

  -- Pricing (in dollars)
  price_payg DECIMAL(10, 2) CHECK (price_payg >= 0),
  price_fullterm DECIMAL(10, 2) CHECK (price_fullterm >= 0),
  price_shortterm DECIMAL(10, 2) CHECK (price_shortterm >= 0),
  pricing_dollars_per_credit DECIMAL(10, 4) NOT NULL DEFAULT 9.50,

  -- Frequency shared across all time slots in the group
  frequency TEXT CHECK (frequency IN ('Biweekly', 'Weekly', 'Monthly', 'Yearly')),

  -- Timestamps
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Add trigger for updated_at
CREATE TRIGGER set_timestamp_schedule_groups
  BEFORE UPDATE ON schedule_groups
  FOR EACH ROW
  EXECUTE FUNCTION trigger_set_timestamp();

-- Add indexes
CREATE INDEX idx_schedule_groups_listing_outlet ON schedule_groups(listing_outlet_id);
CREATE INDEX idx_schedule_groups_package_types ON schedule_groups USING GIN (package_types);
CREATE INDEX idx_schedule_groups_is_progressive ON schedule_groups(is_progressive);
CREATE INDEX idx_schedule_groups_full_term_start ON schedule_groups(full_term_start_date);

-- Add constraints
ALTER TABLE schedule_groups
ADD CONSTRAINT check_schedule_groups_package_types_not_empty
  CHECK (array_length(package_types, 1) > 0);

CREATE TABLE scheduleExceptions (
    exception_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    schedule_id uuid REFERENCES schedules(schedule_id) ON DELETE CASCADE,
    exception_date DATE NOT NULL,
    exception_type VARCHAR(20) CHECK (exception_type IN ('cancelled', 'rescheduled')) NOT NULL,
    reason VARCHAR(255),
    replacement_start_date TIMESTAMP,
    replacement_end_date TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    UNIQUE (schedule_id, exception_date)
);

CREATE INDEX idx_schedule_exceptions_schedule_date ON scheduleExceptions(schedule_id, exception_date);

CREATE OR REPLACE FUNCTION calculate_short_term_classes(full_term_class_count INTEGER)
RETURNS INTEGER AS $$
BEGIN
    RETURN CEIL(full_term_class_count * 0.25);
END;
$$ LANGUAGE plpgsql STABLE;
COMMENT ON FUNCTION calculate_short_term_classes IS 'Calculate short-term package classes as 25% of full-term package classes, rounded up.';

CREATE OR REPLACE FUNCTION is_valid_package_combination(types package_types[])
RETURNS BOOLEAN AS $$
BEGIN
    -- Valid combinations:
    -- 1) ['pay-as-you-go']
    -- 2) ['full-term']
    -- 3} ['full-term', 'short-term']
    -- 4) ['trial']
    iF array_length(types, 1) = 1 THEN
        RETURN types[1] IN ('full-term', 'pay-as-you-go', 'trial');
    END IF;

    IF array_length(types, 1) = 2 THEN
        RETURN 'full-term' = ANY(types) AND 'short-term' = ANY(types);
    END IF;

    -- Invalid if more than 2 types
    RETURN false;
END;
$$ LANGUAGE plpgsql STABLE;
COMMENT ON FUNCTION is_valid_package_combination IS 'Validate that package type combination is one of the three allowed configurations."]';


CREATE OR REPLACE FUNCTION trigger_calculate_short_term_classes()
RETURNS TRIGGER AS $$
BEGIN
    -- only calculate if full-term is in package_types and full_term_class_count is set
    IF 'full-term' = ANY(NEW.package_types) AND NEW.full_term_class_count IS NOT NULL THEN
        NEW.short_term_class_count := calculate_short_term_classes(NEW.full_term_class_count);
    ELSE
        NEW.short_term_class_count := NULL; -- No short-term classes if no full-term package
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER set_short_term_class_count
    BEFORE INSERT OR UPDATE OF full_term_class_count ON schedules
    FOR EACH ROW
    EXECUTE FUNCTION trigger_calculate_short_term_classes();

CREATE OR REPLACE FUNCTION trigger_update_classes_remaining()
RETURNS TRIGGER AS $$
BEGIN
    NEW.classes_remaining := NEW.classes_total - NEW.classes_attended;

    -- update extension eligibility for short-term bookings
    IF NEW.enrolled_package_type = 'short-term' THEN
        -- can extend if: not already extended AND has classes remaining
        NEW.can_extend_to_full_term := (
            NEW.upgraded_from_booking_id IS NULL AND 
            NEW.classes_remaining > 0
        );

        IF NEW.classes_remaining = 1 AND NEW.can_extend_to_full_term THEN
            -- would need to be set based on the actual class start time
            -- for now, we will set to NULL and handle it in application layer
            NEW.extension_deadline := NULL;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_booking_classes
    BEFORE INSERT OR UPDATE OF classes_attended, classes_total ON bookings
    FOR EACH ROW
    EXECUTE FUNCTION trigger_update_classes_remaining();

CREATE OR REPLACE FUNCTION can_book_package_type(
    p_schedule_id UUID,
    p_package_type package_types,
    p_user_id UUID,
    p_current_time TIMESTAMP DEFAULT NOW()
)
RETURNS TABLE(
    can_book BOOLEAN,
    reason TEXT
) AS $$
DECLARE
    v_schedule RECORD;
    v_has_shortterm BOOLEAN;
BEGIN
    -- Get schedule details
    SELECT * FROM schedules
    WHERE schedule_id = p_schedule_id;

    -- Check if package type is available
    IF NOT (p_package_type = ANY(v_schedule.package_types)) THEN
        RETURN QUERY SELECT true, 'Package type not available for this schedule';
        RETURN;
    END IF;
    
    -- Pay-as-you-go always available
    IF p_package_type = 'pay-as-you-go' THEN
        RETURN QUERY SELECT true, 'Pay-as-you-go is always available';
        RETURN;
    END IF;

    -- short-term validation
    IF p_package_type = 'short-term' THEN
        -- check if user has already used short-term
        SELECT EXISTS (
            SELECT 1 FROM bookings b
            JOIN schedules s ON b.schedule_id = s.schedule_id
            WHERE b.child_id IN (
                SELECT child_id FROM children WHERE parent_id = p_user_id
            )
            AND s.schedule_id = p_schedule_id
            AND b.has_used_short_term = true
        ) INTO v_has_shortterm;

        IF v_has_shortterm THEN
            RETURN QUERY SELECT false, 'Short-term already used for this schedule';
            RETURN;
        END IF;

        -- check if past full-term start date (for progressive schedules)
        IF v_schedule.is_progressive AND v_schedule.full_term_start_date IS NOT NULL THEN
            IF p_current_time >= v_schedule.full_term_start_date THEN
                RETURN QUERY SELECT false, 'Short-term booking window has closed for this schedule';
                RETURN;
            END IF;
        END IF;

        RETURN QUERY SELECT true, 'Short-term booking is available';
        RETURN;
    END IF;

    -- full-term validation
    IF p_package_type = 'full-term' THEN
        -- check if progressive and past start date
        IF v_schedule.is_progressive AND v_schedule.full_term_start_date IS NOT NULL THEN
            IF p_current_time > v_schedule.full_term_start_date THEN 
               RETURN QUERY SELECT false, 'Cannot join progressive class mid-cycle';
                RETURN;
            END IF;
        END IF;

        RETURN QUERY SELECT true, 'Full-term booking is available';
        RETURN;
    END IF;

    RETURN QUERY SELECT false, 'Unknown package type';
END;
$$ LANGUAGE plpgsql STABLE;
COMMENT ON FUNCTION can_book_package_type IS 'Validate if a user can book a specific package type at current time, considering progressive classes and short term usage.';

CREATE TABLE payment_requests (
    request_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    amount NUMERIC(10, 2) NOT NULL,
    credits INTEGER NOT NULL CHECK (credits > 0),
    topup_offer_code VARCHAR(50)
        CHECK (topup_offer_code IS NULL OR topup_offer_code IN ('FIRST_TOPUP_8', 'FIRST_TOPUP_15')),
    reference_number VARCHAR(255) UNIQUE NOT NULL,
    hitpay_payment_id VARCHAR(255) UNIQUE NOT NULL,
    status payment_status NOT NULL DEFAULT 'PENDING',
    webhook_received BOOLEAN NOT NULL DEFAULT FALSE,
    settled_at TIMESTAMP,
    receipt_email_sent_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP
);

ALTER TABLE referrals
    ADD CONSTRAINT referrals_rewarded_payment_request_fkey
    FOREIGN KEY (rewarded_payment_request_id)
    REFERENCES payment_requests(request_id)
    ON DELETE SET NULL;

CREATE UNIQUE INDEX referrals_rewarded_payment_request_uidx
    ON referrals(rewarded_payment_request_id)
    WHERE rewarded_payment_request_id IS NOT NULL;

CREATE INDEX payment_requests_completed_user_idx
    ON payment_requests(user_id, created_at, request_id)
    WHERE status = 'COMPLETED';

CREATE UNIQUE INDEX payment_requests_first_topup_active_uidx
    ON payment_requests(user_id)
    WHERE topup_offer_code IS NOT NULL
      AND status IN ('PENDING', 'COMPLETED');

-- Stores a sanitised audit trail of HitPay delivery attempts. Raw request
-- bodies and HMAC signatures are deliberately excluded.
CREATE TABLE payment_webhook_events (
    webhook_event_id BIGSERIAL PRIMARY KEY,
    payment_request_id UUID REFERENCES payment_requests(request_id) ON DELETE SET NULL,
    reference_number VARCHAR(255),
    hitpay_payment_id VARCHAR(255),
    payment_status VARCHAR(50),
    amount NUMERIC(10, 2),
    signature_valid BOOLEAN NOT NULL,
    processing_status VARCHAR(20) NOT NULL
        CHECK (processing_status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'REJECTED', 'FAILED')),
    response_code INTEGER,
    error_code VARCHAR(100),
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ
);

CREATE INDEX payment_webhook_events_received_idx
    ON payment_webhook_events(received_at DESC);

CREATE INDEX payment_webhook_events_payment_idx
    ON payment_webhook_events(payment_request_id, received_at DESC);

CREATE TABLE transactions (
    transaction_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    parent_id uuid REFERENCES parents(parent_id) NOT NULL,
    child_id uuid REFERENCES children(child_id),
    listing_id uuid REFERENCES listings(listing_id),
    used_credit INTEGER NOT NULL,
    transaction_type transaction_types NOT NULL,
    payment_request_id uuid REFERENCES payment_requests(request_id) ON DELETE SET NULL,
    referral_id INTEGER REFERENCES referrals(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE UNIQUE INDEX transactions_payment_request_uidx
    ON transactions(payment_request_id)
    WHERE payment_request_id IS NOT NULL;

CREATE UNIQUE INDEX transactions_referral_reward_uidx
    ON transactions(referral_id, parent_id)
    WHERE referral_id IS NOT NULL AND transaction_type = 'CREDIT';

CREATE TRIGGER set_timestamp_transactions
    BEFORE UPDATE ON transactions
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE reviews (
    review_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    booking_id uuid,
    listing_id uuid REFERENCES listings(listing_id) NOT NULL,
    partner_id uuid REFERENCES partners(partner_id) NOT NULL,
    user_id uuid REFERENCES users(user_id) NOT NULL,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment VARCHAR(5000) NOT NULL,
    tags TEXT[] NOT NULL DEFAULT '{}',
    attended_at_least_one BOOLEAN,
    status VARCHAR(20) NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden')),
    moderation_reason VARCHAR(500),
    moderated_at TIMESTAMPTZ,
    moderated_by UUID,
    partner_reply VARCHAR(1000),
    partner_replied_at TIMESTAMPTZ,
    review_opened_at TIMESTAMPTZ,
    review_deadline TIMESTAMPTZ,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE UNIQUE INDEX reviews_booking_uidx ON reviews(booking_id) WHERE booking_id IS NOT NULL;
CREATE INDEX reviews_listing_published_idx ON reviews(listing_id, created_at DESC) WHERE status = 'published';
CREATE INDEX reviews_partner_idx ON reviews(partner_id, created_at DESC);

CREATE TRIGGER set_timestamp_reviews
    BEFORE UPDATE ON reviews
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE categoriesListings (
    id SERIAL PRIMARY KEY,
    name categories
);

INSERT INTO categoriesListings (name) 
    VALUES
    ('Music'),
    ('Sports');

-- Normalized category catalogue. The legacy enum/table above is retained
-- temporarily so existing deployments can migrate without a destructive cutover.
CREATE TABLE activity_categories (
    category_id SERIAL PRIMARY KEY,
    name VARCHAR(60) NOT NULL,
    slug VARCHAR(80) NOT NULL UNIQUE,
    is_active BOOLEAN NOT NULL DEFAULT true,
    display_order INTEGER NOT NULL DEFAULT 0 CHECK (display_order >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_activity_categories_name_ci
    ON activity_categories (LOWER(name));
CREATE INDEX idx_activity_categories_active_order
    ON activity_categories (is_active, display_order, name);

CREATE TRIGGER set_timestamp_activity_categories
    BEFORE UPDATE ON activity_categories
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

INSERT INTO activity_categories (name, slug, display_order)
VALUES ('Music', 'music', 0), ('Sports', 'sports', 1);

CREATE TABLE partner_activity_categories (
    partner_id UUID NOT NULL REFERENCES partners(partner_id) ON DELETE CASCADE,
    category_id INTEGER NOT NULL REFERENCES activity_categories(category_id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (partner_id, category_id)
);

CREATE INDEX idx_partner_activity_categories_category
    ON partner_activity_categories (category_id, partner_id);

CREATE TABLE listing_activity_categories (
    listing_id UUID NOT NULL REFERENCES listings(listing_id) ON DELETE CASCADE,
    category_id INTEGER NOT NULL REFERENCES activity_categories(category_id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (listing_id, category_id)
);

CREATE INDEX idx_listing_activity_categories_category
    ON listing_activity_categories (category_id, listing_id);

INSERT INTO partner_activity_categories (partner_id, category_id)
SELECT DISTINCT p.partner_id, ac.category_id
FROM partners p
CROSS JOIN LATERAL UNNEST(p.categories) legacy_category
JOIN activity_categories ac
  ON LOWER(ac.name) = LOWER(legacy_category::text);

INSERT INTO listing_activity_categories (listing_id, category_id)
SELECT l.listing_id, pac.category_id
FROM listings l
JOIN partner_activity_categories pac ON pac.partner_id = l.partner_id;

CREATE TABLE packageTypes (
    ID SERIAL PRIMARY KEY,
    name VARCHAR(100),
    package_type package_types
);

INSERT INTO packageTypes (name, package_type) 
    VALUES
    ('Trial', 'trial'),
    ('Pay-as-you-go', 'pay-as-you-go'),
    ('Short term package', 'short-term'),
    ('Full term package', 'full-term');

CREATE TABLE ageGroups (
    id SERIAL PRIMARY KEY,
    name age_groups,
    min_age INTEGER,
    max_age INTEGER
);

INSERT INTO ageGroups (name, min_age, max_age) 
    VALUES
    ('infant', 0, 1),
    ('toddler', 1, 2),
    ('preschooler', 3, 6),
    ('above-7', 7, null);

-- ADMIN PORTAL
CREATE TABLE admins (
    admin_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    username VARCHAR(20),
    password VARCHAR(200)
);

INSERT INTO admins (username, password)
    VALUES('superadmin', '$2b$10$tk2dxadGFGRMGsj3mjJr2OQ4VpsxvS7cSvajbTUbRJIchUOvYOAGO');

CREATE TABLE platform_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value DECIMAL(10, 4) NOT NULL CHECK (setting_value > 0),
    updated_by UUID REFERENCES admins(admin_id),
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE account_suspension_audit (
    audit_id BIGSERIAL PRIMARY KEY,
    account_type VARCHAR(20) NOT NULL CHECK (account_type IN ('parent', 'partner')),
    account_id UUID NOT NULL,
    action VARCHAR(20) NOT NULL CHECK (action IN ('suspended', 'restored')),
    reason TEXT,
    expires_at TIMESTAMPTZ,
    changed_by UUID NOT NULL REFERENCES admins(admin_id),
    changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX account_suspension_audit_account_idx
    ON account_suspension_audit (account_type, account_id, changed_at DESC);

INSERT INTO platform_settings (setting_key, setting_value)
VALUES ('partner_dollars_per_credit', 9.50);

CREATE TABLE platform_setting_history (
    history_id BIGSERIAL PRIMARY KEY,
    setting_key TEXT NOT NULL,
    old_value DECIMAL(10, 4),
    new_value DECIMAL(10, 4) NOT NULL,
    changed_by UUID REFERENCES admins(admin_id),
    changed_at TIMESTAMP DEFAULT NOW(),
    effective_from TIMESTAMP NOT NULL DEFAULT NOW()
);

INSERT INTO platform_setting_history
    (setting_key, old_value, new_value, changed_by, effective_from)
VALUES ('first_topup_promotion_enabled', NULL, 1, NULL, NOW());

INSERT INTO platform_setting_history
    (setting_key, old_value, new_value, changed_by, effective_from)
VALUES
    ('first_topup_credits_1', NULL, 8, NULL, NOW()),
    ('first_topup_credits_2', NULL, 15, NULL, NOW()),
    ('first_topup_rate_8', NULL, 9.75, NULL, NOW()),
    ('first_topup_rate_15', NULL, 9.45, NULL, NOW());

-- Immutable actor-attributed history for sensitive operational mutations.
CREATE TABLE audit_events (
    audit_id BIGSERIAL PRIMARY KEY,
    actor_type VARCHAR(20) NOT NULL
        CHECK (actor_type IN ('admin', 'partner', 'user', 'system')),
    actor_id UUID,
    action VARCHAR(100) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id VARCHAR(255) NOT NULL,
    before_state JSONB,
    after_state JSONB,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    request_id VARCHAR(100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX audit_events_created_idx
    ON audit_events(created_at DESC, audit_id DESC);
CREATE INDEX audit_events_entity_idx
    ON audit_events(entity_type, entity_id, created_at DESC);
CREATE INDEX audit_events_actor_idx
    ON audit_events(actor_type, actor_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_audit_event_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'audit events are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_events_append_only
    BEFORE UPDATE OR DELETE ON audit_events
    FOR EACH ROW EXECUTE FUNCTION prevent_audit_event_mutation();

-- Immutable manual corrections to parent and partner credit balances.
CREATE TABLE credit_adjustments (
    adjustment_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    account_type VARCHAR(20) NOT NULL CHECK (account_type IN ('parent', 'partner')),
    parent_id UUID REFERENCES users(user_id) ON DELETE RESTRICT,
    partner_id UUID REFERENCES partners(partner_id) ON DELETE RESTRICT,
    credit_delta INTEGER NOT NULL CHECK (credit_delta <> 0),
    balance_before INTEGER NOT NULL CHECK (balance_before >= 0),
    balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
    reason VARCHAR(1000) NOT NULL CHECK (LENGTH(TRIM(reason)) >= 10),
    reference VARCHAR(200),
    idempotency_key VARCHAR(100) NOT NULL UNIQUE,
    created_by UUID NOT NULL REFERENCES admins(admin_id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (balance_after = balance_before + credit_delta),
    CHECK (
      (account_type = 'parent' AND parent_id IS NOT NULL AND partner_id IS NULL)
      OR
      (account_type = 'partner' AND partner_id IS NOT NULL AND parent_id IS NULL)
    )
);

CREATE INDEX credit_adjustments_parent_created_idx
    ON credit_adjustments(parent_id, created_at DESC)
    WHERE parent_id IS NOT NULL;
CREATE INDEX credit_adjustments_partner_created_idx
    ON credit_adjustments(partner_id, created_at DESC)
    WHERE partner_id IS NOT NULL;

ALTER TABLE transactions
    ADD COLUMN credit_adjustment_id UUID
    REFERENCES credit_adjustments(adjustment_id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX transactions_credit_adjustment_uidx
    ON transactions(credit_adjustment_id)
    WHERE credit_adjustment_id IS NOT NULL;

CREATE TABLE refund_requests (
    refund_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE RESTRICT,
    parent_id UUID NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
    requested_credits INTEGER NOT NULL CHECK (requested_credits > 0),
    reason VARCHAR(1000) NOT NULL,
    internal_notes VARCHAR(2000),
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'processed', 'rejected', 'failed')),
    requested_by UUID NOT NULL REFERENCES admins(admin_id) ON DELETE RESTRICT,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_by UUID REFERENCES admins(admin_id) ON DELETE RESTRICT,
    reviewed_at TIMESTAMPTZ,
    review_note VARCHAR(1000),
    idempotency_key UUID NOT NULL UNIQUE,
    credit_adjustment_id UUID REFERENCES credit_adjustments(adjustment_id) ON DELETE RESTRICT
);
CREATE INDEX refund_requests_status_requested_idx
  ON refund_requests(status, requested_at DESC);

CREATE OR REPLACE FUNCTION prevent_credit_adjustment_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'credit adjustments are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER credit_adjustments_immutable
    BEFORE UPDATE OR DELETE ON credit_adjustments
    FOR EACH ROW EXECUTE FUNCTION prevent_credit_adjustment_mutation();

INSERT INTO platform_setting_history
    (setting_key, old_value, new_value, effective_from)
VALUES ('partner_dollars_per_credit', NULL, 9.50, NOW());

INSERT INTO platform_setting_history
    (setting_key, old_value, new_value, effective_from)
VALUES
    ('parent_credit_rate_1_10', NULL, 12.00, NOW()),
    ('parent_credit_rate_11_20', NULL, 10.00, NOW()),
    ('parent_credit_rate_21_30', NULL, 9.75, NOW()),
    ('parent_credit_rate_31_plus', NULL, 9.40, NOW());

CREATE TABLE partnerForms (
    id SERIAL PRIMARY KEY,
    company_name VARCHAR(255) NOT NULL,
    contact_person_name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    message TEXT,
    responded BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TRIGGER set_timestamp_partner_forms
    BEFORE UPDATE ON partnerForms
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE customer_support_requests (
    support_request_id BIGSERIAL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(255) NOT NULL,
    issue_type VARCHAR(40) NOT NULL CHECK (
      issue_type IN (
        'MISSING_CREDITS', 'PAYMENT_FAILED', 'BOOKING', 'ACCOUNT_ACCESS',
        'CANCELLATION_REFUND', 'OTHER'
      )
    ),
    payment_reference VARCHAR(120),
    message TEXT NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'OPEN' CHECK (
      status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')
    ),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_customer_support_requests_status_created
  ON customer_support_requests(status, created_at DESC);

CREATE TRIGGER set_timestamp_customer_support_requests
    BEFORE UPDATE ON customer_support_requests
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE password_resets (
    reset_id SERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
    token VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT NOW(),
    expires_at TIMESTAMP NOT NULL
);

CREATE INDEX idx_password_resets_token ON password_resets(token);
CREATE INDEX idx_password_resets_user ON password_resets(user_id);

CREATE TABLE otpRequests (
    otp_id SERIAL PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    otp VARCHAR(6) NOT NULL,
    is_verified BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    expires_at TIMESTAMP NOT NULL
);

-- BOOKINGS: stores user bookings for listings
CREATE TABLE bookings (
    booking_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    listing_id uuid REFERENCES listings(listing_id) ON DELETE CASCADE,
    schedule_id uuid REFERENCES schedules(schedule_id) ON DELETE CASCADE,
    user_id uuid REFERENCES users(user_id) ON DELETE CASCADE,
    child_id uuid REFERENCES children(child_id) ON DELETE RESTRICT,
    schedule_group_id UUID REFERENCES schedule_groups(schedule_group_id) ON DELETE CASCADE,
    start_date TIMESTAMP NOT NULL,
    end_date TIMESTAMP NOT NULL,
    enrolled_package_type package_types,
    classes_total INTEGER,
    classes_attended INTEGER DEFAULT 0,
    classes_remaining INTEGER,
    has_used_short_term BOOLEAN DEFAULT false,
    can_extend_to_full_term BOOLEAN DEFAULT false,
    extension_deadline TIMESTAMP,
    upgraded_from_booking_id UUID REFERENCES bookings(booking_id),
    upgraded_at TIMESTAMPTZ,
    upgrade_credits INTEGER CHECK (upgrade_credits IS NULL OR upgrade_credits > 0),
    dollars_per_credit DECIMAL(10, 4),
    charged_credits INTEGER,
    status VARCHAR(20) NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
    policy_snapshot JSONB NOT NULL DEFAULT '{"version":1,"cancellation_notice_hours":24,"refund_before_deadline_percent":100,"refund_after_deadline_percent":0,"makeup_allowed":false,"makeup_notice_hours":24,"class_requirements":""}'::jsonb,
    waiver_snapshot JSONB,
    waiver_acknowledged_at TIMESTAMPTZ,
    waiver_acknowledged_by UUID REFERENCES users(user_id),
    cancelled_at TIMESTAMP,
    cancelled_by VARCHAR(20),
    cancellation_reason VARCHAR(1000),
    refunded_credits INTEGER CHECK (refunded_credits IS NULL OR refunded_credits >= 0),
    refund_percentage INTEGER CHECK (refund_percentage IS NULL OR refund_percentage BETWEEN 0 AND 100),
    confirmation_email_sent_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TRIGGER set_timestamp_bookings
    BEFORE UPDATE ON bookings
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

ALTER TABLE referrals
    ADD CONSTRAINT referrals_rewarded_booking_fkey
    FOREIGN KEY (rewarded_booking_id)
    REFERENCES bookings(booking_id)
    ON DELETE SET NULL;

CREATE UNIQUE INDEX referrals_rewarded_booking_uidx
    ON referrals(rewarded_booking_id)
    WHERE rewarded_booking_id IS NOT NULL;

-- Helpful index for overlap checks by user and date range
CREATE INDEX idx_bookings_user_date ON bookings (user_id, start_date, end_date);
-- Index for checking schedule capacity
CREATE INDEX idx_bookings_schedule_date ON bookings (schedule_id, start_date, end_date);
CREATE INDEX idx_bookings_active_schedule_date ON bookings (schedule_id, start_date, end_date) WHERE status = 'confirmed';
-- Keep schedule_id for tracking which specific time slots were attended
CREATE INDEX idx_bookings_schedule_group ON bookings(schedule_group_id);

CREATE TABLE promotions (
  promotion_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  partner_id UUID NOT NULL REFERENCES partners(partner_id) ON DELETE CASCADE,
  listing_id UUID NOT NULL REFERENCES listings(listing_id) ON DELETE CASCADE,
  schedule_group_id UUID NOT NULL REFERENCES schedule_groups(schedule_group_id) ON DELETE CASCADE,
  package_type package_types NOT NULL,
  promotional_credit_cost INTEGER NOT NULL CHECK (promotional_credit_cost > 0),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  max_redemptions INTEGER NOT NULL CHECK (max_redemptions > 0),
  per_user_redemption_limit INTEGER NOT NULL DEFAULT 1 CHECK (per_user_redemption_limit > 0),
  eligibility VARCHAR(30) NOT NULL CHECK (eligibility IN ('first_time_customer', 'everyone', 'selected_users')),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paused', 'rejected', 'terminated')),
  funded_by VARCHAR(20) CHECK (funded_by IN ('partner', 'platform', 'shared')),
  submitted_by VARCHAR(20) NOT NULL DEFAULT 'partner' CHECK (submitted_by IN ('partner', 'admin')),
  platform_funding_percentage NUMERIC(5,2) CHECK (platform_funding_percentage IS NULL OR platform_funding_percentage BETWEEN 0 AND 100),
  reviewed_by UUID REFERENCES admins(admin_id),
  reviewed_at TIMESTAMPTZ,
  rejection_reason VARCHAR(500),
  terminated_at TIMESTAMPTZ,
  terminated_by UUID REFERENCES admins(admin_id),
  termination_reason VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at)
);

CREATE TRIGGER set_timestamp_promotions
  BEFORE UPDATE ON promotions
  FOR EACH ROW
  EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE promotion_allowed_users (
  promotion_id UUID NOT NULL REFERENCES promotions(promotion_id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  PRIMARY KEY (promotion_id, user_id)
);

ALTER TABLE bookings
  ADD COLUMN promotion_id UUID REFERENCES promotions(promotion_id),
  ADD COLUMN standard_credits INTEGER,
  ADD COLUMN partner_credited_credits INTEGER;

CREATE TABLE promotion_redemptions (
  redemption_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  promotion_id UUID NOT NULL REFERENCES promotions(promotion_id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
  booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE RESTRICT,
  charged_credits INTEGER NOT NULL CHECK (charged_credits > 0),
  standard_credits INTEGER NOT NULL CHECK (standard_credits > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (booking_id)
);

CREATE INDEX promotions_partner_idx ON promotions(partner_id, created_at DESC);
CREATE INDEX promotions_active_lookup_idx
  ON promotions(schedule_group_id, package_type, starts_at, ends_at)
  WHERE status = 'approved';
CREATE INDEX promotion_redemptions_promotion_idx ON promotion_redemptions(promotion_id);
CREATE INDEX promotion_redemptions_user_limit_idx ON promotion_redemptions(promotion_id, user_id);

ALTER TABLE reviews
    ADD CONSTRAINT reviews_booking_fk
    FOREIGN KEY (booking_id) REFERENCES bookings(booking_id) ON DELETE CASCADE;
ALTER TABLE reviews
    ADD CONSTRAINT reviews_moderator_fk
    FOREIGN KEY (moderated_by) REFERENCES admins(admin_id);

CREATE TYPE occurrence_status AS ENUM ('scheduled', 'completed', 'cancelled', 'rescheduled');

CREATE TABLE class_occurrences (
    occurrence_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    booking_id UUID REFERENCES bookings(booking_id) ON DELETE CASCADE NOT NULL,

    -- Scheduled time for this specific class
    scheduled_date TIMESTAMP NOT NULL,
    scheduled_end_date TIMESTAMP NOT NULL,

    -- Class status and tracking
    status occurrence_status DEFAULT 'scheduled',
    attended BOOLEAN DEFAULT false,

    -- If rescheduled, track the new date
    rescheduled_to TIMESTAMP,

    -- Occurrence sequence (1st class, 2nd class, etc.)
    occurrence_number INTEGER NOT NULL CHECK (occurrence_number > 0),

    -- Cancellation/rescheduling info
    cancellation_reason TEXT,
    cancelled_by VARCHAR(50), -- 'partner' or 'user'

    -- Links a partner-created replacement class to the cancelled occurrence.
    -- The unique index below makes make-up creation idempotent.
    makeup_for_occurrence_id UUID REFERENCES class_occurrences(occurrence_id),

    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),

    -- Ensure unique occurrence numbers per booking
    UNIQUE (booking_id, occurrence_number)
);

-- Indexes for common queries
CREATE INDEX idx_occurrences_booking ON class_occurrences(booking_id);
CREATE INDEX idx_occurrences_scheduled_date ON class_occurrences(scheduled_date);
CREATE INDEX idx_occurrences_status ON class_occurrences(status);
CREATE UNIQUE INDEX idx_occurrences_makeup_source
    ON class_occurrences(makeup_for_occurrence_id)
    WHERE makeup_for_occurrence_id IS NOT NULL;

-- Trigger for updated_at
CREATE TRIGGER set_timestamp_class_occurrences
    BEFORE UPDATE ON class_occurrences
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

-- NOTIFICATIONS: generic notification system for users, partners, and admins
CREATE TABLE notifications (
    notification_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    recipient_type TEXT CHECK (recipient_type IN ('user','partner','admin')) NOT NULL,
    recipient_id uuid NOT NULL,
    type TEXT NOT NULL,                           -- e.g. 'booking', 'listing_update', 'user_registration'
    title VARCHAR(255) NOT NULL,
    message VARCHAR(2000),
    data JSONB,                                   -- extra payload e.g. { listing_id, start_date, end_date, credit }
    is_read BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TRIGGER set_timestamp_notifications
    BEFORE UPDATE ON notifications
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

-- Partner settlement ledger. Earnings are recognized per delivered session and
-- locked into immutable payout batches before a manual bank transfer is recorded.
CREATE TABLE partner_payouts (
    payout_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    partner_id UUID NOT NULL REFERENCES partners(partner_id) ON DELETE RESTRICT,
    period_start TIMESTAMPTZ NOT NULL,
    period_end TIMESTAMPTZ NOT NULL,
    total_credits NUMERIC(12, 4) NOT NULL DEFAULT 0 CHECK (total_credits >= 0),
    gross_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (gross_amount >= 0),
    adjustment_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    net_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (net_amount >= 0),
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PAID', 'VOID')),
    transfer_reference VARCHAR(255),
    notes VARCHAR(1000),
    generated_by UUID NOT NULL REFERENCES admins(admin_id) ON DELETE RESTRICT,
    paid_by UUID REFERENCES admins(admin_id) ON DELETE RESTRICT,
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (period_end > period_start)
);

CREATE TABLE partner_earnings (
    earning_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    partner_id UUID NOT NULL REFERENCES partners(partner_id) ON DELETE RESTRICT,
    booking_id UUID REFERENCES bookings(booking_id) ON DELETE RESTRICT,
    occurrence_id UUID REFERENCES class_occurrences(occurrence_id) ON DELETE RESTRICT,
    source TEXT NOT NULL CHECK (source IN ('BOOKING_OCCURRENCE', 'OPENING_BALANCE', 'MANUAL_ADJUSTMENT')),
    listing_id UUID REFERENCES listings(listing_id) ON DELETE RESTRICT,
    credits NUMERIC(12, 4) NOT NULL CHECK (
      (source = 'MANUAL_ADJUSTMENT' AND credits <> 0)
      OR (source <> 'MANUAL_ADJUSTMENT' AND credits >= 0)
    ),
    dollars_per_credit NUMERIC(10, 4) NOT NULL CHECK (dollars_per_credit > 0),
    gross_amount NUMERIC(12, 2) NOT NULL CHECK (
      (source = 'MANUAL_ADJUSTMENT' AND gross_amount <> 0)
      OR (source <> 'MANUAL_ADJUSTMENT' AND gross_amount >= 0)
    ),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'AVAILABLE', 'IN_PAYOUT', 'SETTLED', 'REVERSED')),
    occurrence_number INTEGER CHECK (occurrence_number IS NULL OR occurrence_number > 0),
    available_at TIMESTAMPTZ,
    settled_at TIMESTAMPTZ,
    payout_id UUID REFERENCES partner_payouts(payout_id) ON DELETE RESTRICT,
    credit_adjustment_id UUID REFERENCES credit_adjustments(adjustment_id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX partner_earnings_occurrence_uidx
    ON partner_earnings(occurrence_id) WHERE occurrence_id IS NOT NULL;
CREATE INDEX partner_earnings_partner_status_available_idx
    ON partner_earnings(partner_id, status, available_at);
CREATE INDEX partner_earnings_payout_idx ON partner_earnings(payout_id);
CREATE UNIQUE INDEX partner_earnings_credit_adjustment_uidx
    ON partner_earnings(credit_adjustment_id)
    WHERE credit_adjustment_id IS NOT NULL;

-- Helpful indexes to fetch notifications by recipient
CREATE INDEX idx_notifications_recipient ON notifications (recipient_type, recipient_id);
CREATE INDEX idx_notifications_created_at ON notifications (created_at);
CREATE UNIQUE INDEX notifications_recipient_event_uidx
    ON notifications (recipient_type, recipient_id, (data->>'event_key'))
    WHERE data ? 'event_key';

-- CLASS REMINDERS: prevents duplicate in-app and email reminders across retries.
CREATE TABLE class_reminders (
    reminder_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    occurrence_id UUID NOT NULL REFERENCES class_occurrences(occurrence_id) ON DELETE CASCADE,
    scheduled_for TIMESTAMP NOT NULL,
    notification_id UUID REFERENCES notifications(notification_id) ON DELETE SET NULL,
    email_sent_at TIMESTAMPTZ,
    email_attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (email_attempt_count >= 0),
    last_email_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (occurrence_id, scheduled_for)
);

CREATE INDEX class_reminders_pending_email_idx
    ON class_reminders (scheduled_for, email_attempt_count)
    WHERE email_sent_at IS NULL;

CREATE TRIGGER set_timestamp_class_reminders
    BEFORE UPDATE ON class_reminders
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();

CREATE TABLE makeup_requests (
    request_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    occurrence_id UUID NOT NULL REFERENCES class_occurrences(occurrence_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    partner_id UUID NOT NULL REFERENCES partners(partner_id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'offered', 'confirmed', 'rejected', 'withdrawn', 'expired')),
    reason VARCHAR(1000),
    preferred_dates JSONB NOT NULL DEFAULT '[]'::jsonb,
    original_start_date TIMESTAMP NOT NULL,
    original_end_date TIMESTAMP NOT NULL,
    offered_start_date TIMESTAMP,
    offered_end_date TIMESTAMP,
    partner_response VARCHAR(1000),
    reviewed_at TIMESTAMP,
    confirmed_at TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_makeup_requests_active_occurrence
  ON makeup_requests (occurrence_id)
  WHERE status IN ('pending', 'offered', 'confirmed');
CREATE INDEX idx_makeup_requests_user ON makeup_requests (user_id, created_at DESC);
CREATE INDEX idx_makeup_requests_partner ON makeup_requests (partner_id, status, created_at DESC);

CREATE TRIGGER set_timestamp_makeup_requests
    BEFORE UPDATE ON makeup_requests
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_timestamp();
