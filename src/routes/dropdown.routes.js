/**
 * Dropdown Routes
 */
const express = require('express');
const router = express.Router();
const dropdownController = require('../controllers/dropdown.controller');
const { authenticate, authorize } = require('../middlewares/auth');

// Get all dropdowns grouped by category (public - used for form dropdowns)
router.get('/all', dropdownController.getAllDropdowns);

// World countries and the cities of one country (company form)
router.get('/world/countries', dropdownController.getWorldCountries);
router.get('/world/cities', dropdownController.getWorldCities);

// Get dropdowns by specific category (public - used for form dropdowns)
router.get('/category/:category', dropdownController.getDropdownsByCategory);

// Create new dropdown value (admin only)
router.post('/', authenticate, dropdownController.createDropdown);

// Update dropdown value
router.put('/:id', authenticate, authorize('settings.manage'), dropdownController.updateDropdown);

// Delete dropdown value
router.delete('/:id', authenticate, authorize('settings.manage'), dropdownController.deleteDropdown);

module.exports = router;
